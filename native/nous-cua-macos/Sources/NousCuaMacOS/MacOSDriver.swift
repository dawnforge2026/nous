import Foundation
import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Darwin
import ImageIO
@preconcurrency import ScreenCaptureKit
import Security
import UniformTypeIdentifiers
import NousCuaCore

private final class LockedBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: T

    init(_ initial: T) {
        self.storage = initial
    }

    func set(_ value: T) {
        lock.lock()
        storage = value
        lock.unlock()
    }

    func get() -> T {
        lock.lock()
        let value = storage
        lock.unlock()
        return value
    }
}

private struct WindowRecord {
    let cgWindowId: CGWindowID
    let info: WindowInfo
    let zIndex: Int
    let isOnScreen: Bool
}

private struct CachedVerifiedIdentity {
    let startTimeMs: Int64?
    let identity: VerifiedAppIdentity
    let cachedAt: Date
}

private struct CachedSCContent {
    let content: SCShareableContent
    let fetchedAt: Date
}

/// Hosts an optional listen-only `CGEventTap` on a dedicated background `CFRunLoop` thread
/// so genuine physical human mouse movements / clicks / Escape presses preempt active scripts
/// without interfering with normal desktop input or requiring main-thread RunLoop execution.
private final class MacOSHumanInputTapMonitor: @unchecked Sendable {
    private let guardState: HumanInputPreemptionGuard
    private let lock = NSLock()
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var runLoop: CFRunLoop?
    private var active = false

    init(guardState: HumanInputPreemptionGuard) {
        self.guardState = guardState
    }

    var isTapActive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return active
    }

    func startIfNeeded() -> Bool {
        lock.lock()
        if active {
            lock.unlock()
            return true
        }
        lock.unlock()

        let mask: CGEventMask =
            (1 << CGEventType.mouseMoved.rawValue)
            | (1 << CGEventType.leftMouseDragged.rawValue)
            | (1 << CGEventType.rightMouseDragged.rawValue)
            | (1 << CGEventType.leftMouseDown.rawValue)
            | (1 << CGEventType.rightMouseDown.rawValue)
            | (1 << CGEventType.keyDown.rawValue)

        let userInfo = Unmanaged.passUnretained(self).toOpaque()
        guard let port = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: { _, type, event, refcon in
                guard let refcon = refcon else {
                    return Unmanaged.passUnretained(event)
                }
                let monitor = Unmanaged<MacOSHumanInputTapMonitor>.fromOpaque(refcon).takeUnretainedValue()
                monitor.handleTapCallback(type: type, event: event)
                return Unmanaged.passUnretained(event)
            },
            userInfo: userInfo
        ) else {
            return false
        }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0)
        guard let rlSource = source else {
            CFMachPortInvalidate(port)
            return false
        }

        let readySem = DispatchSemaphore(value: 0)
        lock.lock()
        self.tap = port
        self.runLoopSource = rlSource
        self.active = true
        lock.unlock()

        let thread = Thread { [weak self] in
            guard let self = self else {
                readySem.signal()
                return
            }
            let currentRL = CFRunLoopGetCurrent()
            self.lock.lock()
            self.runLoop = currentRL
            self.lock.unlock()
            CFRunLoopAddSource(currentRL, rlSource, .commonModes)
            CGEvent.tapEnable(tap: port, enable: true)
            readySem.signal()
            CFRunLoopRun()
        }
        thread.name = "dev.nous.cua.human-input-tap"
        thread.qualityOfService = .userInteractive
        thread.start()
        _ = readySem.wait(timeout: .now() + .milliseconds(300))
        return true
    }

    func stop() {
        lock.lock()
        let port = tap
        let source = runLoopSource
        let rl = runLoop
        tap = nil
        runLoopSource = nil
        runLoop = nil
        active = false
        lock.unlock()

        if let port = port {
            CGEvent.tapEnable(tap: port, enable: false)
            CFMachPortInvalidate(port)
        }
        if let rl = rl {
            if let source = source {
                CFRunLoopRemoveSource(rl, source, .commonModes)
            }
            CFRunLoopStop(rl)
        }
    }

    private func handleTapCallback(type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            lock.lock()
            let port = tap
            lock.unlock()
            if let port = port {
                CGEvent.tapEnable(tap: port, enable: true)
            }
            return
        }

        let userData = event.getIntegerValueField(.eventSourceUserData)
        switch type {
        case .mouseMoved:
            guardState.observeTapEvent(kind: .mouseMoved, userData: userData, location: event.location)
        case .leftMouseDragged, .rightMouseDragged:
            guardState.observeTapEvent(kind: .mouseDragged, userData: userData, location: event.location)
        case .leftMouseDown, .rightMouseDown:
            guardState.observeTapEvent(kind: .mouseDown, userData: userData, location: event.location)
        case .keyDown:
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            guardState.observeTapEvent(kind: .keyDown, userData: userData, keyCode: keyCode)
        default:
            break
        }
    }
}

/// Live macOS implementation of `DesktopCuaDriver` built strictly on Apple system frameworks:
/// Accessibility (`AXUIElement` + `AXManualAccessibility`), `ScreenCaptureKit` (macOS 14+
/// `SCScreenshotManager` with macOS 13.3 `SCStream` single-frame fallback), `CoreGraphics`,
/// `Security`, `Carbon`, and `AppKit`.
public final class MacOSDriver: DesktopCuaDriver {
    private let cache: SnapshotCache
    private let stateLock = NSLock()
    private var windowsById: [String: WindowRecord] = [:]
    private var orderedWindows: [WindowRecord] = []
    private var verifiedIdentityCache: [pid_t: CachedVerifiedIdentity] = [:]
    private let scContentLock = NSLock()
    private var cachedSCContent: CachedSCContent?
    private let preemptionGuard = HumanInputPreemptionGuard()
    private lazy var inputTapMonitor = MacOSHumanInputTapMonitor(guardState: preemptionGuard)
    private var snapshotCounter: Int64 = 0
    private var screenshotCounter: Int64 = 0

    private static let identityCacheTTLSeconds: TimeInterval = 30.0
    private static let scContentCacheTTLSeconds: TimeInterval = 3.0
    private static let defaultCaptureMaxWidth = 1280
    private static let systemChromeBundleIds: Set<String> = WindowFilter.systemChromeBundleIds
    private static let inactiveSpaceCaptureHint =
        "Target window is on an inactive or fullscreen macOS Space where ScreenCaptureKit may reject capture. Call action \"focus\" on this window first (or operate from a regular Desktop Space) and retry."

    public init(cache: SnapshotCache = SnapshotCache()) {
        self.cache = cache
    }

    public func requestPermission(kind: String) -> (ok: Bool, granted: Bool) {
        switch kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "accessibility":
            let promptKey = "AXTrustedCheckOptionPrompt" as CFString
            let options = [promptKey: kCFBooleanTrue as Any] as CFDictionary
            let granted = AXIsProcessTrustedWithOptions(options)
            return (true, granted)
        case "screen_recording", "screenrecording", "screen-recording":
            let granted = CGRequestScreenCaptureAccess()
            return (true, granted)
        default:
            return (false, false)
        }
    }

    // MARK: - Capabilities & Session Probes

    public func capabilities(params: CapabilitiesParams) throws -> CapabilitiesResult {
        let axTrusted = AXIsProcessTrusted()
        let srPreflight = CGPreflightScreenCaptureAccess()
        let session = probeSessionState()
        let secureInput = IsSecureEventInputEnabled()

        let unavailableReason: DesktopCuaErrorCode?
        if let sessionReason = session.unavailableReason {
            unavailableReason = sessionReason
        } else if !axTrusted && !srPreflight {
            unavailableReason = .permissionDenied
        } else if secureInput {
            unavailableReason = .secureInputActive
        } else {
            unavailableReason = nil
        }

        let isAvailable = (session.state == .active)
            && (session.unavailableReason == nil)
            && (axTrusted || srPreflight)

        let responsible = Bundle.main.bundleIdentifier
            ?? ProcessInfo.processInfo.processName

        return CapabilitiesResult(
            available: isAvailable,
            provider: .macosAx,
            backgroundInput: axTrusted,
            helperVersion: desktopCuaHelperVersion,
            responsibleProcess: responsible,
            sessionState: session.state,
            permissions: DesktopCuaPermissions(
                accessibility: axTrusted ? .granted : .denied,
                screenRecording: srPreflight ? .granted : .denied
            ),
            unavailableReason: unavailableReason
        )
    }

    private func probeSessionState() -> (state: DesktopCuaSessionState, unavailableReason: DesktopCuaErrorCode?) {
        guard let rawDict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
            return (.disconnected, .desktopSessionDisconnected)
        }

        if let lockedNum = rawDict["CGSSessionScreenIsLocked"] as? NSNumber, lockedNum.boolValue {
            return (.locked, .desktopSessionLocked)
        }
        if let lockedBool = rawDict["CGSSessionScreenIsLocked"] as? Bool, lockedBool {
            return (.locked, .desktopSessionLocked)
        }

        if let onConsoleNum = rawDict["kCGSSessionOnConsoleKey"] as? NSNumber, !onConsoleNum.boolValue {
            return (.locked, .desktopSessionLocked)
        }
        if let onConsoleBool = rawDict["kCGSSessionOnConsoleKey"] as? Bool, !onConsoleBool {
            return (.locked, .desktopSessionLocked)
        }

        var displayCount: UInt32 = 0
        let displayStatus = CGGetActiveDisplayList(0, nil, &displayCount)
        if displayStatus != .success || displayCount == 0 {
            return (.active, .noActiveDisplay)
        }

        return (.active, nil)
    }

    private func assertDesktopSessionReady(
        requireAccessibility: Bool,
        requireScreenRecording: Bool,
        checkSecureInput: Bool,
        windowId: String? = nil
    ) throws {
        let session = probeSessionState()
        if let reason = session.unavailableReason {
            let message: String
            switch reason {
            case .desktopSessionLocked:
                message = "Desktop session is locked; GUI observation and input are unavailable."
            case .desktopSessionDisconnected:
                message = "No active macOS Aqua GUI session is attached."
            case .noActiveDisplay:
                message = "No active display is available for desktop CUA."
            default:
                message = "Desktop session is unavailable (\(reason.rawValue))."
            }
            throw DesktopCuaFailure(
                code: reason,
                message: message,
                retryable: true,
                windowId: windowId
            )
        }

        if requireAccessibility && !AXIsProcessTrusted() {
            throw DesktopCuaFailure(
                code: .permissionDenied,
                message: "macOS Accessibility permission is required for desktop CUA.",
                retryable: false,
                windowId: windowId
            )
        }

        if requireScreenRecording && !CGPreflightScreenCaptureAccess() {
            throw DesktopCuaFailure(
                code: .permissionDenied,
                message: "macOS Screen Recording permission is required for window capture.",
                retryable: false,
                windowId: windowId
            )
        }

        if checkSecureInput && IsSecureEventInputEnabled() {
            throw DesktopCuaFailure(
                code: .secureInputActive,
                message: "macOS Secure Event Input is currently active; synthetic keyboard input is blocked.",
                retryable: true,
                windowId: windowId
            )
        }
    }

    // MARK: - Verified App Identity

    private func executablePath(for pid: pid_t) -> String? {
        let maxLen = Int(MAXPATHLEN) * 4
        var buffer = [CChar](repeating: 0, count: maxLen)
        let bytesWritten = proc_pidpath(pid, &buffer, UInt32(maxLen))
        guard bytesWritten > 0 else { return nil }
        buffer[maxLen - 1] = 0
        let raw = String(cString: buffer)
        guard !raw.isEmpty else { return nil }
        return URL(fileURLWithPath: raw).standardizedFileURL.resolvingSymlinksInPath().path
    }

    private func bsdProcessInfo(for pid: pid_t) -> (startTimeMs: Int64?, uid: uid_t?) {
        var info = proc_bsdinfo()
        let infoSize = Int32(MemoryLayout<proc_bsdinfo>.size)
        let rc = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, infoSize)
        if rc == infoSize {
            let startMs: Int64?
            if info.pbi_start_tvsec > 0 {
                startMs = Int64(info.pbi_start_tvsec) * 1000 + Int64(info.pbi_start_tvusec) / 1000
            } else {
                startMs = nil
            }
            return (startMs, info.pbi_uid)
        }
        return (nil, nil)
    }

    private func inspectCodeSignature(pid: pid_t) -> (identifier: String?, teamId: String?, valid: Bool?) {
        let attributes: [CFString: Any] = [kSecGuestAttributePid: NSNumber(value: pid)]
        var guestCode: SecCode?
        let copyStatus = SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, SecCSFlags(), &guestCode)
        guard copyStatus == errSecSuccess, let code = guestCode else {
            return (nil, nil, nil)
        }

        let validityStatus = SecCodeCheckValidity(code, SecCSFlags(), nil)
        let isValid = (validityStatus == errSecSuccess)

        var staticCode: SecStaticCode?
        let staticStatus = SecCodeCopyStaticCode(code, SecCSFlags(), &staticCode)
        guard staticStatus == errSecSuccess, let sCode = staticCode else {
            return (nil, nil, isValid)
        }

        var infoCF: CFDictionary?
        let flags = SecCSFlags(rawValue: kSecCSSigningInformation)
        let infoStatus = SecCodeCopySigningInformation(sCode, flags, &infoCF)
        guard infoStatus == errSecSuccess, let info = infoCF as? [String: Any] else {
            return (nil, nil, isValid)
        }

        let identifier = info[kSecCodeInfoIdentifier as String] as? String
        let teamId = info[kSecCodeInfoTeamIdentifier as String] as? String
        return (identifier, teamId, isValid)
    }

    private func buildVerifiedAppIdentity(
        pid: pid_t,
        runningApp: NSRunningApplication? = nil
    ) -> VerifiedAppIdentity {
        let now = Date()
        let bsd = bsdProcessInfo(for: pid)

        // Reuse cached (pid, processStartTimeMs) -> VerifiedAppIdentity within TTL so routine
        // RPCs avoid per-call Mach-O disk SecCodeCheckValidity sweeps across all running PIDs.
        stateLock.lock()
        if let cached = verifiedIdentityCache[pid],
           cached.startTimeMs == bsd.startTimeMs,
           now.timeIntervalSince(cached.cachedAt) < Self.identityCacheTTLSeconds {
            stateLock.unlock()
            return cached.identity
        }
        stateLock.unlock()

        let app = runningApp ?? NSRunningApplication(processIdentifier: pid)
        let startTimeMs: Int64? = bsd.startTimeMs ?? app?.launchDate.map {
            Int64(($0.timeIntervalSince1970 * 1000.0).rounded())
        }
        let exePath = executablePath(for: pid)
            ?? app?.executableURL?.standardizedFileURL.resolvingSymlinksInPath().path
        let sig = inspectCodeSignature(pid: pid)
        let bundleId = app?.bundleIdentifier ?? sig.identifier
        let appId = bundleId ?? exePath ?? "pid:\(pid)"
        let elevated = (bsd.uid == 0)

        let preliminary = VerifiedAppIdentity(
            appId: appId,
            pid: pid,
            processStartTimeMs: startTimeMs,
            bundleId: bundleId,
            executablePath: exePath,
            packageFamilyName: nil,
            signingTeamId: sig.teamId,
            codeSignValid: sig.valid,
            elevated: elevated,
            sensitiveCategory: nil
        )
        let category = HardDenylist.classifySensitiveCategory(preliminary)
        let verified = VerifiedAppIdentity(
            appId: preliminary.appId,
            pid: preliminary.pid,
            processStartTimeMs: preliminary.processStartTimeMs,
            bundleId: preliminary.bundleId,
            executablePath: preliminary.executablePath,
            packageFamilyName: nil,
            signingTeamId: preliminary.signingTeamId,
            codeSignValid: preliminary.codeSignValid,
            elevated: preliminary.elevated,
            sensitiveCategory: category
        )

        stateLock.lock()
        if verifiedIdentityCache.count >= 256 {
            let cutoff = now.addingTimeInterval(-Self.identityCacheTTLSeconds)
            verifiedIdentityCache = verifiedIdentityCache.filter { $0.value.cachedAt > cutoff }
        }
        verifiedIdentityCache[pid] = CachedVerifiedIdentity(
            startTimeMs: bsd.startTimeMs,
            identity: verified,
            cachedAt: now
        )
        stateLock.unlock()
        return verified
    }

    // MARK: - Apps & Windows Enumeration

    public func apps(params: AppsParams) throws -> AppsResult {
        let includeBackground = params.includeBackground ?? false
        let records = refreshWindowRecords()
        var windowCountsByPid: [pid_t: Int] = [:]
        for record in records {
            windowCountsByPid[record.info.pid, default: 0] += 1
        }

        let myPid = getpid()
        let running = NSWorkspace.shared.runningApplications
        var results: [AppInfo] = []

        for app in running {
            let pid = app.processIdentifier
            if pid <= 0 || pid == myPid { continue }
            if !includeBackground && app.activationPolicy != .regular {
                continue
            }
            let identity = buildVerifiedAppIdentity(pid: pid, runningApp: app)
            let name = app.localizedName ?? identity.bundleId ?? identity.appId
            results.append(
                AppInfo(
                    app: identity,
                    name: name,
                    active: app.isActive,
                    windowCount: windowCountsByPid[pid] ?? 0
                )
            )
        }

        return AppsResult(apps: results)
    }

    public func windows(params: WindowsParams) throws -> WindowsResult {
        invalidateSCContentCache()
        let records = refreshWindowRecords()
        let includeMinimized = params.includeMinimized ?? true
        let filterAppId = params.appId.map(normalizeDesktopCuaAppId)

        let filtered = records.compactMap { record -> WindowInfo? in
            let info = record.info
            if !includeMinimized && info.minimized {
                return nil
            }
            if let wanted = filterAppId, !wanted.isEmpty {
                let candidateApp = normalizeDesktopCuaAppId(info.app.appId)
                let candidateBundle = info.app.bundleId.map(normalizeDesktopCuaAppId)
                let candidateExe = info.app.executablePath.map(normalizeDesktopCuaAppId)
                if candidateApp != wanted && candidateBundle != wanted && candidateExe != wanted {
                    return nil
                }
            }
            return info
        }

        return WindowsResult(windows: filtered)
    }

    public func lookupWindow(windowId: String) -> WindowInfo? {
        stateLock.lock()
        let existing = windowsById[windowId]?.info
        stateLock.unlock()
        if let found = existing {
            return found
        }
        _ = refreshWindowRecords()
        stateLock.lock()
        let refreshed = windowsById[windowId]?.info
        stateLock.unlock()
        return refreshed
    }

    public func lookupCachedElement(windowId: String, ref: String, snapshotId: String?) -> CachedElementEntry? {
        cache.lookupElement(windowId: windowId, ref: ref, snapshotId: snapshotId)
    }

    public func isFocusedElementSecure(windowId: String) -> Bool {
        guard let win = lookupWindow(windowId: windowId),
              let focusedEl = queryFocusedAXElement(pid: win.pid) else {
            return false
        }
        return isAXElementSecure(focusedEl)
    }

    public func cachedPasswordRects(windowId: String) -> [Rect] {
        cache.latestSnapshot(forWindow: windowId)?.passwordRects ?? []
    }

    public func lookupScreenshotSpace(screenshotId: String) -> ScreenshotCoordinateSpace? {
        cache.screenshotSpace(byId: screenshotId)
    }

    private func refreshWindowRecords() -> [WindowRecord] {
        let allRaw = CGWindowListCopyWindowInfo(
            [.optionAll, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] ?? []

        let onScreenRaw = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] ?? []

        var onScreenIds = Set<CGWindowID>()
        for dict in onScreenRaw {
            if let num = (dict[kCGWindowNumber as String] as? NSNumber)?.uint32Value {
                onScreenIds.insert(CGWindowID(num))
            }
        }

        let myPid = getpid()
        let frontmostPid = queryLiveFrontmostPid() ?? -1
        let focusedAXHint = focusedAXWindowHint(for: frontmostPid)

        var runningByPid: [pid_t: NSRunningApplication] = [:]
        for app in NSWorkspace.shared.runningApplications {
            runningByPid[app.processIdentifier] = app
        }
        // Evict identity cache entries for exited PIDs.
        let activePids = Set(runningByPid.keys)
        stateLock.lock()
        verifiedIdentityCache = verifiedIdentityCache.filter { activePids.contains($0.key) }
        stateLock.unlock()

        var identityCache: [pid_t: VerifiedAppIdentity] = [:]

        struct ProvisionalWindow {
            let cgWindowId: CGWindowID
            let zIndex: Int
            let windowId: String
            let pid: pid_t
            let rawTitle: String
            let ownerName: String
            let title: String
            let identity: VerifiedAppIdentity
            let bounds: Rect
            let isOnScreen: Bool
            let isAppHidden: Bool
            let isMinimizedViaAX: Bool
            let minimized: Bool
        }

        var provisional: [ProvisionalWindow] = []

        for (zIdx, dict) in allRaw.enumerated() {
            guard let layer = (dict[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0 else {
                continue
            }
            let alpha = (dict[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha.isFinite && alpha > 0.0 else {
                continue
            }
            guard let cgNum = (dict[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let ownerPidVal = (dict[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else {
                continue
            }
            if ownerPidVal <= 0 || ownerPidVal == myPid {
                continue
            }
            guard let bounds = parseWindowBounds(dict[kCGWindowBounds as String]),
                  bounds.width >= 2,
                  bounds.height >= 2 else {
                continue
            }

            let runningApp = runningByPid[ownerPidVal]
            let isProhibited = (runningApp?.activationPolicy == .prohibited)
            let isRegular = (runningApp?.activationPolicy == .regular)
            if isProhibited {
                continue
            }

            let cgWindowId = CGWindowID(cgNum)
            let rawTitle = (dict[kCGWindowName as String] as? String) ?? ""
            let isOnScreen = onScreenIds.contains(cgWindowId)
                || ((dict[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false)
            if WindowFilter.isPhantomMenuBarStrip(bounds: bounds, rawTitle: rawTitle, isOnScreen: isOnScreen) {
                continue
            }

            let identity: VerifiedAppIdentity
            if let cached = identityCache[ownerPidVal] {
                identity = cached
            } else {
                let built = buildVerifiedAppIdentity(pid: ownerPidVal, runningApp: runningApp)
                identityCache[ownerPidVal] = built
                identity = built
            }

            let ownerName = (dict[kCGWindowOwnerName as String] as? String)
                ?? runningApp?.localizedName
                ?? identity.appId
            let isHidden = runningApp?.isHidden ?? false

            var axMinimized = false
            let decision = WindowFilter.evaluateCandidate(
                layer: layer,
                alpha: alpha,
                ownerPid: ownerPidVal,
                selfPid: myPid,
                bounds: bounds,
                rawTitle: rawTitle,
                ownerName: ownerName,
                bundleId: identity.bundleId,
                executablePath: identity.executablePath,
                isProhibitedActivationPolicy: isProhibited,
                isRegularActivationPolicy: isRegular,
                isOnScreen: isOnScreen,
                isAppHidden: isHidden,
                isMinimizedViaAX: {
                    let minVal = self.isWindowMinimizedViaAX(pid: ownerPidVal, title: rawTitle, bounds: bounds)
                    axMinimized = minVal
                    return minVal
                }
            )
            guard case .keep(let minimized) = decision else {
                continue
            }

            let title = rawTitle.isEmpty ? ownerName : rawTitle
            let windowId = "win_macos_\(ownerPidVal)_\(cgNum)"
            provisional.append(
                ProvisionalWindow(
                    cgWindowId: cgWindowId,
                    zIndex: zIdx,
                    windowId: windowId,
                    pid: ownerPidVal,
                    rawTitle: rawTitle,
                    ownerName: ownerName,
                    title: title,
                    identity: identity,
                    bounds: bounds,
                    isOnScreen: isOnScreen,
                    isAppHidden: isHidden,
                    isMinimizedViaAX: axMinimized,
                    minimized: minimized
                )
            )
        }

        provisional = WindowFilter.filterOffscreenAppKitBackingShells(
            provisional,
            ownerPid: { $0.pid },
            bounds: { $0.bounds },
            rawTitle: { $0.rawTitle },
            ownerName: { $0.ownerName },
            isOnScreen: { $0.isOnScreen },
            isAppHidden: { $0.isAppHidden },
            isMinimizedViaAX: { $0.isMinimizedViaAX }
        )

        let focusedCandidates = provisional.map { item in
            FocusedWindowCandidate(
                windowId: item.windowId,
                pid: item.pid,
                rawTitle: item.rawTitle,
                title: item.title,
                bounds: item.bounds,
                isOnScreen: item.isOnScreen,
                minimized: item.minimized
            )
        }
        let focusedWindowId = WindowFilter.selectFocusedWindowId(
            candidates: focusedCandidates,
            frontmostPid: frontmostPid,
            focusedAXHint: focusedAXHint
        )

        var records: [WindowRecord] = []
        records.reserveCapacity(provisional.count)
        var byId: [String: WindowRecord] = [:]

        for item in provisional {
            let info = WindowInfo(
                windowId: item.windowId,
                pid: item.pid,
                processStartTimeMs: item.identity.processStartTimeMs,
                title: item.title,
                app: item.identity,
                bounds: item.bounds,
                dpiScale: dpiScale(for: item.bounds),
                minimized: item.minimized,
                focused: item.windowId == focusedWindowId,
                elevated: item.identity.elevated ?? false
            )
            let record = WindowRecord(
                cgWindowId: item.cgWindowId,
                info: info,
                zIndex: item.zIndex,
                isOnScreen: item.isOnScreen
            )
            records.append(record)
            byId[item.windowId] = record
        }

        stateLock.lock()
        orderedWindows = records
        windowsById = byId
        stateLock.unlock()

        return records
    }

    private func resolveWindowRecord(windowId: String) throws -> WindowRecord {
        let records = refreshWindowRecords()
        if let found = records.first(where: { $0.info.windowId == windowId }) {
            return found
        }
        throw DesktopCuaFailure(
            code: .windowNotFound,
            message: "Window \(windowId) was not found.",
            retryable: true,
            windowId: windowId
        )
    }

    private func parseWindowBounds(_ raw: Any?) -> Rect? {
        guard let dict = raw as? [String: Any],
              let x = (dict["X"] as? NSNumber)?.doubleValue,
              let y = (dict["Y"] as? NSNumber)?.doubleValue,
              let width = (dict["Width"] as? NSNumber)?.doubleValue,
              let height = (dict["Height"] as? NSNumber)?.doubleValue else {
            return nil
        }
        return Rect(x: x, y: y, width: max(0, width), height: max(0, height))
    }

    private func dpiScale(for bounds: Rect) -> Double {
        let center = CGPoint(x: bounds.x + bounds.width / 2.0, y: bounds.y + bounds.height / 2.0)
        var displayId: CGDirectDisplayID = CGMainDisplayID()
        var count: UInt32 = 0
        if CGGetDisplaysWithPoint(center, 1, &displayId, &count) == .success, count > 0 {
            return displayBackingScale(displayId)
        }
        return displayBackingScale(CGMainDisplayID())
    }

    private func displayBackingScale(_ displayId: CGDirectDisplayID) -> Double {
        guard let mode = CGDisplayCopyDisplayMode(displayId) else { return 1.0 }
        let logicalWidth = Double(mode.width)
        let pixelWidth = Double(mode.pixelWidth)
        guard logicalWidth > 0 else { return 1.0 }
        let ratio = pixelWidth / logicalWidth
        return ratio >= 1.0 ? ratio : 1.0
    }

    // MARK: - Accessibility (A11y) Tree Snapshot

    public func snapshot(params: SnapshotParams) throws -> SnapshotResult {
        try assertDesktopSessionReady(
            requireAccessibility: true,
            requireScreenRecording: false,
            checkSecureInput: false,
            windowId: params.windowId
        )

        let record = try resolveWindowRecord(windowId: params.windowId)
        let win = record.info

        if HardDenylist.isDenylisted(win.app) {
            throw DesktopCuaFailure(
                code: .appDenylisted,
                message: "Target application is blocked by the immutable desktop CUA security denylist.",
                retryable: false,
                windowId: win.windowId,
                appId: normalizeDesktopCuaAppId(win.app.bundleId ?? win.app.appId)
            )
        }

        if win.minimized {
            throw DesktopCuaFailure(
                code: .windowMinimized,
                message: "Target window \(win.windowId) is minimized.",
                retryable: true,
                windowId: win.windowId
            )
        }

        let axApp = AXUIElementCreateApplication(win.pid)
        _ = AXUIElementSetMessagingTimeout(axApp, 2.0)
        // Unlock Electron / Chromium / VS Code accessibility trees on demand.
        _ = AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, true as CFTypeRef)

        guard let axWindow = findAXWindow(axApp: axApp, targetTitle: win.title, targetBounds: win.bounds) else {
            if !record.isOnScreen {
                throw DesktopCuaFailure(
                    code: .windowNotFound,
                    message: "Target window \(win.windowId) is on an inactive or fullscreen macOS Space where Accessibility cannot query its window tree directly. Call action \"focus\" on this window first (or operate from a regular Desktop Space) and retry.",
                    retryable: true,
                    detail: "kAXWindowsAttribute only exposes windows on the currently active macOS Space (isOnScreen=false).",
                    windowId: win.windowId
                )
            }
            throw DesktopCuaFailure(
                code: .windowNotFound,
                message: "Unable to resolve Accessibility window object for \(win.windowId).",
                retryable: true,
                windowId: win.windowId
            )
        }

        let maxDepth = min(max(params.maxDepth ?? 6, 1), 16)
        let interactiveOnly = params.interactiveOnly ?? true
        let maxNodes = cache.maxNodesPerWindow

        var nextIndex = 0
        var totalNodes = 0
        var handlesByRef: [String: AnyObject] = [:]

        // Assign @u0 to the root window node first so ordering is strictly pre-order (@u0, @u1, @u2...).
        func walkPreOrder(_ element: AXUIElement, depth: Int) -> A11yNode? {
            if totalNodes >= maxNodes {
                return nil
            }
            let rawRole = axStringAttribute(element, kAXRoleAttribute) ?? "AXUnknown"
            let subrole = axStringAttribute(element, kAXSubroleAttribute)
            let isSecure = (rawRole == "AXSecureTextField")
                || (subrole == "AXSecureTextField")
                || (subrole == kAXSecureTextFieldSubrole)

            let normalizedRole = isSecure ? "secure_text_field" : normalizeAXRole(rawRole)
            let interactive = isSecure || isInteractiveAXRole(normalizedRole, element: element)

            let bounds = axBoundsRelativeToWindow(element, windowOrigin: win.bounds)
            let title = axStringAttribute(element, kAXTitleAttribute)
            let desc = axStringAttribute(element, kAXDescriptionAttribute)
            let placeholder = axStringAttribute(element, "AXPlaceholderValue")
            let help = axStringAttribute(element, kAXHelpAttribute)

            let name: String? = firstNonEmpty(title, desc, placeholder)
            let description: String? = (help != nil && !help!.isEmpty && help != name) ? help : nil

            // SECURITY INVARIANT: Never read kAXValueAttribute on password fields.
            let value: String? = isSecure ? desktopCuaPasswordRedacted : axValueString(element)
            let enabled = axBoolAttribute(element, kAXEnabledAttribute)
            let focused = axBoolAttribute(element, kAXFocusedAttribute)

            // Reserve current node slot before recursing when keeping it; for structural containers
            // under interactiveOnly, check children first and collapse empty branches.
            let keepUnconditionally = (depth == 0) || !interactiveOnly || interactive
            let assignedRef: String?
            if keepUnconditionally {
                let ref = "@u\(nextIndex)"
                nextIndex += 1
                totalNodes += 1
                handlesByRef[ref] = element
                assignedRef = ref
            } else {
                assignedRef = nil
            }

            var walkedChildren: [A11yNode] = []
            let shouldDescend = depth < maxDepth && !(depth > 1 && rawRole == "AXMenu")
            if shouldDescend && totalNodes < maxNodes {
                let rawChildren = axChildren(element)
                for child in rawChildren {
                    if totalNodes >= maxNodes { break }
                    if let childNode = walkPreOrder(child, depth: depth + 1) {
                        walkedChildren.append(childNode)
                    }
                }
            }

            if let ref = assignedRef {
                return A11yNode(
                    ref: ref,
                    role: normalizedRole,
                    name: name,
                    value: value,
                    description: description,
                    bounds: bounds,
                    enabled: enabled,
                    focused: focused,
                    isPassword: isSecure ? true : (normalizedRole == "text_field" ? false : nil),
                    interactive: interactive,
                    children: walkedChildren.isEmpty ? nil : walkedChildren
                )
            }

            // Structural non-interactive container under interactiveOnly:
            // prune if empty, otherwise lift single child or keep container ref.
            if walkedChildren.isEmpty {
                return nil
            }
            if walkedChildren.count == 1 {
                return walkedChildren[0]
            }
            if totalNodes >= maxNodes {
                return walkedChildren[0]
            }
            let containerRef = "@u\(nextIndex)"
            nextIndex += 1
            totalNodes += 1
            handlesByRef[containerRef] = element
            return A11yNode(
                ref: containerRef,
                role: normalizedRole,
                name: name,
                value: nil,
                description: description,
                bounds: bounds,
                enabled: enabled,
                focused: focused,
                isPassword: nil,
                interactive: false,
                children: walkedChildren
            )
        }

        let rootNode = walkPreOrder(axWindow, depth: 0) ?? A11yNode(
            ref: "@u0",
            role: "window",
            name: win.title,
            bounds: Rect(x: 0, y: 0, width: win.bounds.width, height: win.bounds.height),
            enabled: true,
            interactive: false
        )

        let rawTree = [rootNode]
        let redacted = PasswordRedactor.redactTree(rawTree)
        let snapshotId = nextSnapshotId()

        let previousRecord: CachedSnapshotRecord?
        if params.delta == true {
            if let baseId = params.baseSnapshotId {
                previousRecord = cache.snapshot(byId: baseId)
            } else {
                previousRecord = cache.latestSnapshot(forWindow: win.windowId)
            }
        } else {
            previousRecord = nil
        }

        let diff: TreeDiff?
        if let prev = previousRecord {
            diff = SnapshotCache.computeTreeDiff(
                baseSnapshotId: prev.snapshotId,
                previous: prev.tree,
                current: redacted.nodes
            )
        } else {
            diff = nil
        }

        let stored = cache.storeSnapshot(
            snapshotId: snapshotId,
            windowId: win.windowId,
            pid: win.pid,
            processStartTimeMs: win.processStartTimeMs,
            app: win.app,
            bounds: win.bounds,
            dpiScale: win.dpiScale,
            tree: redacted.nodes,
            nativeHandles: handlesByRef,
            passwordRects: redacted.passwordRects
        )

        return SnapshotResult(
            snapshotId: snapshotId,
            windowId: win.windowId,
            app: win.app,
            bounds: win.bounds,
            dpiScale: win.dpiScale,
            tree: stored.tree,
            diff: diff,
            redactedPasswordCount: redacted.redactedPasswordCount,
            nodeCount: stored.elementsByRef.count
        )
    }

    // MARK: - Occluded Window Screenshot via ScreenCaptureKit

    public func screenshot(params: ScreenshotParams) throws -> ScreenshotResult {
        let normalizedWindowId = params.windowId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveWindowId = (normalizedWindowId?.isEmpty == false) ? normalizedWindowId : nil

        guard let targetWindowId = effectiveWindowId else {
            guard params.fullScreen == true else {
                throw DesktopCuaFailure(
                    code: .windowNotFound,
                    message: "screenshot requires windowId (or fullScreen=true).",
                    retryable: false
                )
            }
            return try captureFullScreenScreenshot(params: params)
        }
        try assertDesktopSessionReady(
            requireAccessibility: false,
            requireScreenRecording: true,
            checkSecureInput: false,
            windowId: targetWindowId
        )

        let record = try resolveWindowRecord(windowId: targetWindowId)
        let win = record.info

        if HardDenylist.isDenylisted(win.app) {
            throw DesktopCuaFailure(
                code: .appDenylisted,
                message: "Target application is blocked by the immutable desktop CUA security denylist.",
                retryable: false,
                windowId: win.windowId,
                appId: normalizeDesktopCuaAppId(win.app.bundleId ?? win.app.appId)
            )
        }

        if win.minimized {
            throw DesktopCuaFailure(
                code: .windowMinimized,
                message: "Target window \(win.windowId) is minimized and cannot be captured.",
                retryable: true,
                windowId: win.windowId
            )
        }

        let cropResolved: (relativeLogical: Rect, globalLogical: Rect)?
        if let crop = params.crop {
            let refSpace = crop.screenshotId.flatMap { cache.screenshotSpace(byId: $0) }
            let fallbackSize = ImageSize(
                width: max(1, Int((win.bounds.width * win.dpiScale).rounded())),
                height: max(1, Int((win.bounds.height * win.dpiScale).rounded()))
            )
            cropResolved = try Geometry.resolveCropRect(
                crop: crop,
                windowBoundsLogical: win.bounds,
                referenceSpace: refSpace,
                fallbackImageSizePx: fallbackSize,
                windowId: win.windowId
            )
        } else {
            cropResolved = nil
        }

        // When no crop is requested, push downscaling straight into SCStreamConfiguration on the GPU
        // so Retina 5K/3K frames avoid unnecessary full-res readback and CPU scaling.
        let effectiveMaxWidth = min(max(params.maxWidth ?? Self.defaultCaptureMaxWidth, 320), 1920)
        let gpuTargetMaxWidth: Int? = (cropResolved == nil) ? effectiveMaxWidth : nil

        let captured = try captureWindowSync(
            cgWindowId: record.cgWindowId,
            windowId: win.windowId,
            bounds: win.bounds,
            dpiScale: win.dpiScale,
            isOnScreen: record.isOnScreen,
            gpuMaxWidth: gpuTargetMaxWidth
        )

        // Gather ALL redaction rectangles (password fields + overlapping hard-denylisted windows).
        var redactionRects: [Rect] = []
        var annotations: [AnnotationBox] = []

        if let latest = cache.latestSnapshot(forWindow: win.windowId) {
            redactionRects.append(contentsOf: latest.passwordRects)
            if params.annotated == true {
                annotations = PasswordRedactor.extractAnnotations(from: latest.tree)
            }
        } else if AXIsProcessTrusted() {
            redactionRects.append(contentsOf: scanPasswordRectsQuick(window: win))
        }

        // Redact any overlapping hard-denylisted window regions (e.g. floating 1Password/Keychain overlays).
        stateLock.lock()
        let snapshotWindows = orderedWindows
        stateLock.unlock()
        for other in snapshotWindows {
            if other.info.windowId == win.windowId { continue }
            if other.info.minimized { continue }
            if HardDenylist.isDenylisted(other.info.app),
               let overlap = Geometry.overlappingWindowRectInTargetWindow(
                   targetBounds: win.bounds,
                   otherBounds: other.info.bounds
               ) {
                redactionRects.append(overlap)
            }
        }

        let processed = try PasswordRedactor.processScreenshot(
            cgImage: captured.image,
            windowBoundsLogical: win.bounds,
            redactionRectsLogical: redactionRects,
            annotations: annotations,
            annotated: params.annotated ?? false,
            format: params.format ?? .jpeg,
            quality: params.quality ?? 82,
            maxWidth: effectiveMaxWidth,
            cropRelLogical: cropResolved?.relativeLogical,
            inlineImage: params.inlineImage ?? true
        )

        let screenshotId = nextScreenshotId()
        cache.storeScreenshotSpace(
            ScreenshotCoordinateSpace(
                screenshotId: screenshotId,
                windowId: win.windowId,
                windowBoundsLogical: win.bounds,
                cropBoundsLogical: cropResolved?.globalLogical,
                imageSizePx: processed.imageSizePx,
                dpiScale: win.dpiScale
            )
        )

        return ScreenshotResult(
            screenshotId: screenshotId,
            windowId: win.windowId,
            app: win.app,
            mimeType: processed.mimeType,
            base64: processed.data.base64EncodedString(),
            byteSize: processed.data.count,
            imageSizePx: processed.imageSizePx,
            windowBoundsLogical: win.bounds,
            cropBoundsLogical: cropResolved?.globalLogical,
            dpiScale: win.dpiScale,
            redactedRegionsCount: processed.redactedRegionsCount,
            borderShown: false,
            captureBackend: captured.backend
        )
    }

    private func captureFullScreenScreenshot(params: ScreenshotParams) throws -> ScreenshotResult {
        let syntheticWindowId = "display_main"
        try assertDesktopSessionReady(
            requireAccessibility: false,
            requireScreenRecording: true,
            checkSecureInput: false,
            windowId: syntheticWindowId
        )

        let mainDisplayId = CGMainDisplayID()
        let rawDisplayBounds = CGDisplayBounds(mainDisplayId)
        let displayBounds = Rect(
            x: Double(rawDisplayBounds.origin.x),
            y: Double(rawDisplayBounds.origin.y),
            width: max(0.0, Double(rawDisplayBounds.size.width)),
            height: max(0.0, Double(rawDisplayBounds.size.height))
        )
        guard displayBounds.width > 0 && displayBounds.height > 0 else {
            throw DesktopCuaFailure(
                code: .noActiveDisplay,
                message: "No active main display with valid bounds is available.",
                retryable: true,
                windowId: syntheticWindowId
            )
        }
        let scale = displayBackingScale(mainDisplayId)

        let cropResolved: (relativeLogical: Rect, globalLogical: Rect)?
        if let crop = params.crop {
            let refSpace = crop.screenshotId.flatMap { cache.screenshotSpace(byId: $0) }
            let fallbackSize = ImageSize(
                width: max(1, Int((displayBounds.width * scale).rounded())),
                height: max(1, Int((displayBounds.height * scale).rounded()))
            )
            cropResolved = try Geometry.resolveCropRect(
                crop: crop,
                windowBoundsLogical: displayBounds,
                referenceSpace: refSpace,
                fallbackImageSizePx: fallbackSize,
                windowId: syntheticWindowId
            )
        } else {
            cropResolved = nil
        }

        let effectiveMaxWidth = min(max(params.maxWidth ?? Self.defaultCaptureMaxWidth, 320), 1920)
        let gpuTargetMaxWidth: Int? = (cropResolved == nil) ? effectiveMaxWidth : nil

        let captured = try captureDisplaySync(
            displayId: mainDisplayId,
            windowId: syntheticWindowId,
            bounds: displayBounds,
            dpiScale: scale,
            gpuMaxWidth: gpuTargetMaxWidth
        )

        // Redact overlapping on-screen hard-denylisted windows and cached password fields.
        let records = refreshWindowRecords()
        var redactionRects: [Rect] = []
        for record in records {
            if record.info.minimized || !record.isOnScreen { continue }
            if HardDenylist.isDenylisted(record.info.app) {
                if let overlap = Geometry.overlappingWindowRectInTargetWindow(
                    targetBounds: displayBounds,
                    otherBounds: record.info.bounds
                ) {
                    redactionRects.append(overlap)
                }
            } else if let latest = cache.latestSnapshot(forWindow: record.info.windowId) {
                for pwRect in latest.passwordRects {
                    let globalPwRect = Rect(
                        x: record.info.bounds.x + pwRect.x,
                        y: record.info.bounds.y + pwRect.y,
                        width: pwRect.width,
                        height: pwRect.height
                    )
                    if let overlap = Geometry.overlappingWindowRectInTargetWindow(
                        targetBounds: displayBounds,
                        otherBounds: globalPwRect
                    ) {
                        redactionRects.append(overlap)
                    }
                }
            }
        }

        let processed = try PasswordRedactor.processScreenshot(
            cgImage: captured.image,
            windowBoundsLogical: displayBounds,
            redactionRectsLogical: redactionRects,
            annotations: [],
            annotated: false,
            format: params.format ?? .jpeg,
            quality: params.quality ?? 82,
            maxWidth: effectiveMaxWidth,
            cropRelLogical: cropResolved?.relativeLogical,
            inlineImage: params.inlineImage ?? true
        )

        let screenshotId = nextScreenshotId()
        cache.storeScreenshotSpace(
            ScreenshotCoordinateSpace(
                screenshotId: screenshotId,
                windowId: syntheticWindowId,
                windowBoundsLogical: displayBounds,
                cropBoundsLogical: cropResolved?.globalLogical,
                imageSizePx: processed.imageSizePx,
                dpiScale: scale
            )
        )

        let displayApp = VerifiedAppIdentity(
            appId: "macos.display",
            pid: 0,
            sensitiveCategory: DesktopCuaSensitiveCategory.none
        )

        return ScreenshotResult(
            screenshotId: screenshotId,
            windowId: syntheticWindowId,
            app: displayApp,
            mimeType: processed.mimeType,
            base64: processed.data.base64EncodedString(),
            byteSize: processed.data.count,
            imageSizePx: processed.imageSizePx,
            windowBoundsLogical: displayBounds,
            cropBoundsLogical: cropResolved?.globalLogical,
            dpiScale: scale,
            redactedRegionsCount: processed.redactedRegionsCount,
            borderShown: false,
            captureBackend: captured.backend
        )
    }

    private func captureDisplaySync(
        displayId: CGDirectDisplayID,
        windowId: String,
        bounds: Rect,
        dpiScale: Double,
        gpuMaxWidth: Int?
    ) throws -> (image: CGImage, backend: String) {
        let semaphore = DispatchSemaphore(value: 0)
        let outcomeBox = LockedBox<Result<(CGImage, String), Error>?>(nil)

        let captureTask = Task.detached(priority: .userInitiated) {
            do {
                let result = try await self.captureDisplayAsync(
                    displayId: displayId,
                    windowId: windowId,
                    bounds: bounds,
                    dpiScale: dpiScale,
                    gpuMaxWidth: gpuMaxWidth
                )
                outcomeBox.set(.success(result))
            } catch {
                outcomeBox.set(.failure(error))
            }
            semaphore.signal()
        }

        let waitResult = semaphore.wait(timeout: .now() + .seconds(12))
        if waitResult == .timedOut {
            captureTask.cancel()
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "ScreenCaptureKit full-display capture timed out.",
                retryable: true,
                windowId: windowId
            )
        }

        guard let finalOutcome = outcomeBox.get() else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "ScreenCaptureKit returned no image for full-display capture.",
                retryable: true,
                windowId: windowId
            )
        }

        switch finalOutcome {
        case .success(let pair):
            return pair
        case .failure(let failure as DesktopCuaFailure):
            throw failure
        case .failure(let error):
            let nsErr = error as NSError
            if nsErr.domain == "com.apple.ScreenCaptureKit.SCStreamErrorDomain" && nsErr.code == -3801 {
                throw DesktopCuaFailure(
                    code: .permissionDenied,
                    message: "Screen Recording permission was denied or expired (macOS Sequoia requires periodic re-approval).",
                    retryable: false,
                    windowId: windowId
                )
            }
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "ScreenCaptureKit full-display capture failed.",
                retryable: true,
                detail: nsErr.localizedDescription,
                windowId: windowId
            )
        }
    }

    private func captureDisplayAsync(
        displayId: CGDirectDisplayID,
        windowId: String,
        bounds: Rect,
        dpiScale: Double,
        gpuMaxWidth: Int?
    ) async throws -> (CGImage, String) {
        var usedCache = false
        var content: SCShareableContent
        if let cached = getCachedSCContent() {
            content = cached
            usedCache = true
        } else {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            storeCachedSCContent(content)
        }
        try Task.checkCancellation()

        var scDisplay = content.displays.first(where: { $0.displayID == displayId }) ?? content.displays.first
        if scDisplay == nil && usedCache {
            invalidateSCContentCache()
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            storeCachedSCContent(content)
            try Task.checkCancellation()
            scDisplay = content.displays.first(where: { $0.displayID == displayId }) ?? content.displays.first
        }

        guard let resolvedDisplay = scDisplay else {
            invalidateSCContentCache()
            throw DesktopCuaFailure(
                code: .noActiveDisplay,
                message: "No active display is present in ScreenCaptureKit shareable content.",
                retryable: true,
                windowId: windowId
            )
        }

        let filter = SCContentFilter(display: resolvedDisplay, excludingWindows: [])
        let config = SCStreamConfiguration()
        let naturalW = max(1, Int((bounds.width * dpiScale).rounded()))
        let naturalH = max(1, Int((bounds.height * dpiScale).rounded()))
        if let maxW = gpuMaxWidth, naturalW > maxW {
            let ratio = Double(maxW) / Double(naturalW)
            config.width = maxW
            config.height = max(1, Int((Double(naturalH) * ratio).rounded()))
        } else {
            config.width = naturalW
            config.height = naturalH
        }
        config.showsCursor = false
        config.scalesToFit = true
        config.capturesAudio = false
        config.pixelFormat = kCVPixelFormatType_32BGRA

        if #available(macOS 14.0, *) {
            let image = try await SCScreenshotManager.captureImage(
                contentFilter: filter,
                configuration: config
            )
            return (image, "ScreenCaptureKit")
        } else {
            config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
            let image = try await MacOSDriver.captureSingleFrameViaSCStream(
                filter: filter,
                configuration: config,
                windowId: windowId
            )
            return (image, "ScreenCaptureKit-SCStream")
        }
    }

    private func invalidateSCContentCache() {
        scContentLock.lock()
        cachedSCContent = nil
        scContentLock.unlock()
    }

    private func getCachedSCContent() -> SCShareableContent? {
        scContentLock.lock()
        defer { scContentLock.unlock() }
        guard let cached = cachedSCContent else { return nil }
        if Date().timeIntervalSince(cached.fetchedAt) <= Self.scContentCacheTTLSeconds {
            return cached.content
        }
        cachedSCContent = nil
        return nil
    }

    private func storeCachedSCContent(_ content: SCShareableContent) {
        scContentLock.lock()
        cachedSCContent = CachedSCContent(content: content, fetchedAt: Date())
        scContentLock.unlock()
    }

    private func captureWindowSync(
        cgWindowId: CGWindowID,
        windowId: String,
        bounds: Rect,
        dpiScale: Double,
        isOnScreen: Bool,
        gpuMaxWidth: Int?
    ) throws -> (image: CGImage, backend: String) {
        let semaphore = DispatchSemaphore(value: 0)
        let outcomeBox = LockedBox<Result<(CGImage, String), Error>?>(nil)

        let captureTask = Task.detached(priority: .userInitiated) {
            do {
                let result = try await self.captureWindowAsync(
                    cgWindowId: cgWindowId,
                    windowId: windowId,
                    bounds: bounds,
                    dpiScale: dpiScale,
                    isOnScreen: isOnScreen,
                    gpuMaxWidth: gpuMaxWidth
                )
                outcomeBox.set(.success(result))
            } catch {
                outcomeBox.set(.failure(error))
            }
            semaphore.signal()
        }

        let waitResult = semaphore.wait(timeout: .now() + .seconds(12))
        if waitResult == .timedOut {
            captureTask.cancel()
            let message = isOnScreen
                ? "ScreenCaptureKit capture timed out for window \(windowId)."
                : "ScreenCaptureKit capture timed out for window \(windowId). \(Self.inactiveSpaceCaptureHint)"
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: message,
                retryable: true,
                detail: isOnScreen ? nil : "isOnScreen=false; window may be on an inactive or fullscreen macOS Space.",
                windowId: windowId
            )
        }

        guard let finalOutcome = outcomeBox.get() else {
            let message = isOnScreen
                ? "ScreenCaptureKit returned no image for window \(windowId)."
                : "ScreenCaptureKit returned no image for window \(windowId). \(Self.inactiveSpaceCaptureHint)"
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: message,
                retryable: true,
                detail: isOnScreen ? nil : "isOnScreen=false; window may be on an inactive or fullscreen macOS Space.",
                windowId: windowId
            )
        }

        switch finalOutcome {
        case .success(let pair):
            return pair
        case .failure(let failure as DesktopCuaFailure):
            if !isOnScreen && failure.code != .permissionDenied && !failure.message.contains("Space") {
                let enrichedDetail: String
                if let existing = failure.detail, !existing.isEmpty {
                    enrichedDetail = "\(existing) (isOnScreen=false; window is on an inactive or fullscreen macOS Space)"
                } else {
                    enrichedDetail = "isOnScreen=false; window is on an inactive or fullscreen macOS Space."
                }
                throw DesktopCuaFailure(
                    code: failure.code,
                    message: "\(failure.message) \(Self.inactiveSpaceCaptureHint)",
                    retryable: true,
                    detail: enrichedDetail,
                    windowId: failure.windowId ?? windowId,
                    appId: failure.appId,
                    target: failure.target
                )
            }
            throw failure
        case .failure(let error):
            let nsErr = error as NSError
            if nsErr.domain == "com.apple.ScreenCaptureKit.SCStreamErrorDomain" && nsErr.code == -3801 {
                throw DesktopCuaFailure(
                    code: .permissionDenied,
                    message: "Screen Recording permission was denied or expired (macOS Sequoia requires periodic re-approval).",
                    retryable: false,
                    windowId: windowId
                )
            }
            let message = isOnScreen
                ? "ScreenCaptureKit capture failed for window \(windowId)."
                : "ScreenCaptureKit capture failed for window \(windowId). \(Self.inactiveSpaceCaptureHint)"
            let detail = isOnScreen
                ? nsErr.localizedDescription
                : "\(nsErr.localizedDescription) (isOnScreen=false; window is on an inactive or fullscreen macOS Space)"
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: message,
                retryable: true,
                detail: detail,
                windowId: windowId
            )
        }
    }

    private func captureWindowAsync(
        cgWindowId: CGWindowID,
        windowId: String,
        bounds: Rect,
        dpiScale: Double,
        isOnScreen: Bool,
        gpuMaxWidth: Int?
    ) async throws -> (CGImage, String) {
        var usedCache = false
        var content: SCShareableContent
        if let cached = getCachedSCContent() {
            content = cached
            usedCache = true
        } else {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            storeCachedSCContent(content)
        }
        try Task.checkCancellation()

        var scWindow = content.windows.first(where: { $0.windowID == cgWindowId })
        if scWindow == nil && usedCache {
            // Invalidate stale SCShareableContent cache on WINDOW_NOT_FOUND and retry once fresh.
            invalidateSCContentCache()
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            storeCachedSCContent(content)
            try Task.checkCancellation()
            scWindow = content.windows.first(where: { $0.windowID == cgWindowId })
        }

        guard let resolvedWindow = scWindow else {
            invalidateSCContentCache()
            let message = isOnScreen
                ? "Target window \(windowId) is not present in ScreenCaptureKit shareable content."
                : "Target window \(windowId) is on an inactive or fullscreen macOS Space and is not present in ScreenCaptureKit shareable content. Call action \"focus\" on this window first (or operate from a regular Desktop Space) and retry."
            throw DesktopCuaFailure(
                code: .windowNotFound,
                message: message,
                retryable: true,
                detail: isOnScreen ? nil : "isOnScreen=false; window is on an inactive or fullscreen macOS Space.",
                windowId: windowId
            )
        }

        let filter = SCContentFilter(desktopIndependentWindow: resolvedWindow)
        let config = SCStreamConfiguration()
        let naturalW = max(1, Int((bounds.width * dpiScale).rounded()))
        let naturalH = max(1, Int((bounds.height * dpiScale).rounded()))
        if let maxW = gpuMaxWidth, naturalW > maxW {
            let ratio = Double(maxW) / Double(naturalW)
            config.width = maxW
            config.height = max(1, Int((Double(naturalH) * ratio).rounded()))
        } else {
            config.width = naturalW
            config.height = naturalH
        }
        config.showsCursor = false
        config.scalesToFit = true
        config.capturesAudio = false
        config.pixelFormat = kCVPixelFormatType_32BGRA

        if #available(macOS 14.0, *) {
            let image = try await SCScreenshotManager.captureImage(
                contentFilter: filter,
                configuration: config
            )
            return (image, "ScreenCaptureKit")
        } else {
            config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
            let image = try await MacOSDriver.captureSingleFrameViaSCStream(
                filter: filter,
                configuration: config,
                windowId: windowId
            )
            return (image, "ScreenCaptureKit-SCStream")
        }
    }

    private static func captureSingleFrameViaSCStream(
        filter: SCContentFilter,
        configuration: SCStreamConfiguration,
        windowId: String
    ) async throws -> CGImage {
        let queue = DispatchQueue(label: "dev.nous.cua.scstream.singleframe")
        let outputBox = LockedBox<SingleFrameSCStreamOutput?>(nil)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let output = SingleFrameSCStreamOutput(windowId: windowId) { result in
                    continuation.resume(with: result)
                }
                outputBox.set(output)
                if Task.isCancelled {
                    output.finish(.failure(CancellationError()))
                    return
                }
                let stream = SCStream(filter: filter, configuration: configuration, delegate: output)
                output.attach(stream: stream)

                do {
                    try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: queue)
                } catch {
                    output.finish(.failure(error))
                    return
                }

                queue.asyncAfter(deadline: .now() + .seconds(5)) {
                    output.finish(
                        .failure(
                            DesktopCuaFailure(
                                code: .helperUnavailable,
                                message: "Timed out waiting for SCStream frame for window \(windowId).",
                                retryable: true,
                                windowId: windowId
                            )
                        )
                    )
                }

                Task.detached {
                    do {
                        try await stream.startCapture()
                    } catch {
                        output.finish(.failure(error))
                    }
                }
            }
        } onCancel: {
            outputBox.get()?.finish(.failure(CancellationError()))
        }
    }

    private func scanPasswordRectsQuick(window: WindowInfo) -> [Rect] {
        let axApp = AXUIElementCreateApplication(window.pid)
        _ = AXUIElementSetMessagingTimeout(axApp, 1.0)
        guard let axWindow = findAXWindow(axApp: axApp, targetTitle: window.title, targetBounds: window.bounds) else {
            return []
        }
        var rects: [Rect] = []
        var visited = 0
        func scan(_ el: AXUIElement, depth: Int) {
            if visited >= 500 || depth > 8 { return }
            visited += 1
            let role = axStringAttribute(el, kAXRoleAttribute) ?? ""
            let subrole = axStringAttribute(el, kAXSubroleAttribute)
            if role == "AXSecureTextField" || subrole == "AXSecureTextField" || subrole == kAXSecureTextFieldSubrole {
                if let bounds = axBoundsRelativeToWindow(el, windowOrigin: window.bounds) {
                    rects.append(bounds)
                }
                return
            }
            for child in axChildren(el) {
                scan(child, depth: depth + 1)
            }
        }
        scan(axWindow, depth: 0)
        return rects
    }

    // MARK: - Physical Human-Input Preemption Monitor

    private func currentGlobalCursorCGPoint() -> CGPoint? {
        guard let ev = CGEvent(source: nil) else { return nil }
        return ev.location
    }

    private func pollHidFallbackIfNeeded() {
        guard preemptionGuard.isArmed, !inputTapMonitor.isTapActive else { return }
        guard let loc = currentGlobalCursorCGPoint() else { return }
        let secMove = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved)
        let escDown = CGEventSource.keyState(.hidSystemState, key: CGKeyCode(HumanInputPreemptionGuard.escapeKeyCode))
        preemptionGuard.observeHidFallback(
            cursorLocation: loc,
            secondsSincePhysicalMouseMove: secMove,
            escapeCurrentlyDown: escDown
        )
    }

    public func inputMonitor(params: InputMonitorParams) throws -> InputMonitorResult {
        switch params.action {
        case .arm:
            _ = inputTapMonitor.startIfNeeded()
            preemptionGuard.arm(
                anchorPoint: currentGlobalCursorCGPoint(),
                deadbandPt: params.deadbandPx
            )
            return preemptionGuard.status(supported: true)
        case .check:
            pollHidFallbackIfNeeded()
            return preemptionGuard.status(supported: true)
        case .disarm:
            preemptionGuard.disarm()
            return preemptionGuard.status(supported: true)
        }
    }

    private func tagSyntheticEvent(_ event: CGEvent, cursorLocation: CGPoint? = nil) {
        event.setIntegerValueField(
            .eventSourceUserData,
            value: HumanInputPreemptionGuard.nousInjectedEventUserData
        )
        preemptionGuard.recordSyntheticEvent(at: cursorLocation)
    }

    /// Queries live frontmost application PID directly from WindowServer via SystemWide AX
    /// (`kAXFocusedApplicationAttribute`), independent of AppKit's RunLoop-cached
    /// `NSWorkspace.shared.frontmostApplication`. Falls back to RunLoop-pumped NSWorkspace.
    private func queryLiveFrontmostPid() -> pid_t? {
        if AXIsProcessTrusted() {
            let systemWide = AXUIElementCreateSystemWide()
            _ = AXUIElementSetMessagingTimeout(systemWide, 0.25)
            var focusedAppRef: CFTypeRef?
            let err = AXUIElementCopyAttributeValue(
                systemWide,
                kAXFocusedApplicationAttribute as CFString,
                &focusedAppRef
            )
            if err == .success,
               let unwrapped = focusedAppRef,
               CFGetTypeID(unwrapped) == AXUIElementGetTypeID() {
                var pid: pid_t = 0
                if AXUIElementGetPid(unwrapped as! AXUIElement, &pid) == .success, pid > 0 {
                    return pid
                }
            }
        }
        _ = CFRunLoopRunInMode(.defaultMode, 0.002, false)
        if let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier, pid > 0 {
            return pid
        }
        return nil
    }

    // MARK: - 3-Tier Action Execution

    public func action(params: ActionParams) throws -> ActionResult {
        if preemptionGuard.isArmed {
            pollHidFallbackIfNeeded()
            try preemptionGuard.assertNotPreempted(windowId: params.windowId)
        }

        if params.action == .launchApp {
            return try executeLaunchApp(params: params)
        }

        let isKeyboardAction = (params.action == .typeText || params.action == .pressKey)
        try assertDesktopSessionReady(
            requireAccessibility: true,
            requireScreenRecording: false,
            checkSecureInput: isKeyboardAction,
            windowId: params.windowId
        )

        guard let windowId = params.windowId, !windowId.isEmpty else {
            throw DesktopCuaFailure(
                code: .windowNotFound,
                message: "windowId is required for action \(params.action.rawValue).",
                retryable: false
            )
        }

        let record = try resolveWindowRecord(windowId: windowId)
        let win = record.info

        if HardDenylist.isDenylisted(win.app) {
            throw DesktopCuaFailure(
                code: .appDenylisted,
                message: "Target application is blocked by the immutable desktop CUA security denylist.",
                retryable: false,
                windowId: win.windowId,
                appId: normalizeDesktopCuaAppId(win.app.bundleId ?? win.app.appId)
            )
        }

        if win.minimized && params.action != .focus {
            throw DesktopCuaFailure(
                code: .windowMinimized,
                message: "Target window \(win.windowId) is minimized.",
                retryable: true,
                windowId: win.windowId
            )
        }

        let focusPolicy = params.focusPolicy ?? .backgroundOnly

        // Resolve & re-validate @uN element ref if provided.
        var cachedEntry: CachedElementEntry?
        var liveAXElement: AXUIElement?
        if let targetRef = params.target {
            guard let entry = cache.lookupElement(
                windowId: win.windowId,
                ref: targetRef,
                snapshotId: params.snapshotId
            ) else {
                throw DesktopCuaFailure(
                    code: .staleElementRef,
                    message: "Element reference \(targetRef) is stale or no longer matches verified bounds/role.",
                    retryable: true,
                    windowId: win.windowId,
                    target: targetRef
                )
            }
            cachedEntry = entry

            if PasswordRedactor.isPasswordNode(entry.node),
               (params.action == .typeText || params.action == .setValue) {
                throw DesktopCuaFailure(
                    code: .passwordFieldBlocked,
                    message: "Typing into secure/password fields via desktop CUA is blocked.",
                    retryable: false,
                    windowId: win.windowId,
                    target: targetRef
                )
            }

            let axEl = try validateLiveAXElement(entry: entry, window: win)
            liveAXElement = axEl

            // Re-verify live password role in case the control dynamically became secure.
            if (params.action == .typeText || params.action == .setValue),
               let el = axEl,
               isAXElementSecure(el) {
                throw DesktopCuaFailure(
                    code: .passwordFieldBlocked,
                    message: "Typing into secure/password fields via desktop CUA is blocked.",
                    retryable: false,
                    windowId: win.windowId,
                    target: targetRef
                )
            }
        }

        let resolvedPoint = try resolveTargetGlobalPoint(
            params: params,
            window: win,
            entry: cachedEntry
        )

        switch params.action {
        case .click:
            return try executeClick(
                window: win,
                axElement: liveAXElement,
                targetRef: params.target,
                point: resolvedPoint,
                focusPolicy: focusPolicy
            )

        case .doubleClick:
            return try executeDoubleClick(
                window: win,
                point: resolvedPoint,
                focusPolicy: focusPolicy
            )

        case .rightClick:
            return try executeRightClick(
                window: win,
                axElement: liveAXElement,
                targetRef: params.target,
                point: resolvedPoint,
                focusPolicy: focusPolicy
            )

        case .move:
            return try executeMove(
                window: win,
                point: resolvedPoint,
                focusPolicy: focusPolicy
            )

        case .drag:
            guard let destination = params.toPoint else {
                throw DesktopCuaFailure(
                    code: .helperUnavailable,
                    message: "toPoint is required for drag.",
                    retryable: false,
                    windowId: win.windowId
                )
            }
            let endPoint = try resolveGlobalPoint(destination, window: win)
            return try executeDrag(
                window: win,
                from: resolvedPoint,
                to: endPoint,
                focusPolicy: focusPolicy
            )

        case .setValue:
            let focusPoint: CGPoint? = (params.target != nil || params.point != nil) ? resolvedPoint : nil
            return try executeSetValue(
                window: win,
                axElement: liveAXElement,
                targetRef: params.target,
                point: focusPoint,
                text: params.text ?? "",
                focusPolicy: focusPolicy
            )

        case .typeText:
            let focusPoint: CGPoint? = (params.target != nil || params.point != nil) ? resolvedPoint : nil
            return try executeTypeText(
                window: win,
                axElement: liveAXElement,
                targetRef: params.target,
                point: focusPoint,
                text: params.text ?? "",
                focusPolicy: focusPolicy
            )

        case .pressKey:
            return try executePressKey(
                window: win,
                keys: params.keys ?? [],
                focusPolicy: focusPolicy
            )

        case .scroll:
            return try executeScroll(
                window: win,
                axElement: liveAXElement,
                targetRef: params.target,
                point: resolvedPoint,
                direction: params.direction ?? .down,
                amount: params.amount ?? 120,
                focusPolicy: focusPolicy
            )

        case .focus:
            // Explicit `focus` action has already passed L1/L2 policy and intentionally brings the window to front.
            try activateWindowAndVerify(window: win, isOnScreen: record.isOnScreen)
            return ActionResult(
                ok: true,
                action: .focus,
                windowId: win.windowId,
                tierUsed: .windowApi,
                focusChanged: true,
                detail: "Focused window \(win.windowId)"
            )

        case .moveResize:
            guard let targetBounds = params.bounds else {
                throw DesktopCuaFailure(
                    code: .helperUnavailable,
                    message: "bounds is required for move_resize.",
                    retryable: false,
                    windowId: win.windowId
                )
            }
            return try executeMoveResize(window: win, isOnScreen: record.isOnScreen, bounds: targetBounds)

        case .launchApp:
            return try executeLaunchApp(params: params)
        }
    }

    public func shutdown() {
        preemptionGuard.disarm()
        inputTapMonitor.stop()
        invalidateSCContentCache()
        cache.clear()
        stateLock.lock()
        windowsById.removeAll()
        orderedWindows.removeAll()
        verifiedIdentityCache.removeAll()
        stateLock.unlock()
    }

    // MARK: - Action Implementations (Tier 1 -> Tier 2 -> Tier 3)

    private func executeClick(
        window: WindowInfo,
        axElement: AXUIElement?,
        targetRef: String?,
        point: CGPoint,
        focusPolicy: DesktopCuaFocusPolicy
    ) throws -> ActionResult {
        // Tier 1: True background AX semantic press (zero focus steal).
        if let el = axElement {
            let pressErr = AXUIElementPerformAction(el, kAXPressAction as CFString)
            if pressErr == .success {
                return ActionResult(
                    ok: true,
                    action: .click,
                    windowId: window.windowId,
                    tierUsed: .a11ySemantic,
                    focusChanged: false,
                    detail: "AXPress executed on \(targetRef ?? "element")"
                )
            }
            if AXUIElementPerformAction(el, kAXPickAction as CFString) == .success {
                return ActionResult(
                    ok: true,
                    action: .click,
                    windowId: window.windowId,
                    tierUsed: .a11ySemantic,
                    focusChanged: false,
                    detail: "AXPick executed on \(targetRef ?? "element")"
                )
            }
            if AXUIElementPerformAction(el, kAXConfirmAction as CFString) == .success {
                return ActionResult(
                    ok: true,
                    action: .click,
                    windowId: window.windowId,
                    tierUsed: .a11ySemantic,
                    focusChanged: false,
                    detail: "AXConfirm executed on \(targetRef ?? "element")"
                )
            }
            if AXUIElementPerformAction(el, "AXOpen" as CFString) == .success {
                return ActionResult(
                    ok: true,
                    action: .click,
                    windowId: window.windowId,
                    tierUsed: .a11ySemantic,
                    focusChanged: false,
                    detail: "AXOpen executed on \(targetRef ?? "element")"
                )
            }
            let rawRole = axStringAttribute(el, kAXRoleAttribute) ?? ""
            if rawRole == "AXIncrementor" || rawRole == "AXSlider" {
                if AXUIElementPerformAction(el, kAXIncrementAction as CFString) == .success {
                    return ActionResult(
                        ok: true,
                        action: .click,
                        windowId: window.windowId,
                        tierUsed: .a11ySemantic,
                        focusChanged: false,
                        detail: "AXIncrement executed on \(targetRef ?? "element")"
                    )
                }
                if AXUIElementPerformAction(el, kAXDecrementAction as CFString) == .success {
                    return ActionResult(
                        ok: true,
                        action: .click,
                        windowId: window.windowId,
                        tierUsed: .a11ySemantic,
                        focusChanged: false,
                        detail: "AXDecrement executed on \(targetRef ?? "element")"
                    )
                }
            }
            var selectedSettable: DarwinBoolean = false
            if AXUIElementIsAttributeSettable(el, kAXSelectedAttribute as CFString, &selectedSettable) == .success,
               selectedSettable.boolValue,
               AXUIElementSetAttributeValue(el, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success {
                return ActionResult(
                    ok: true,
                    action: .click,
                    windowId: window.windowId,
                    tierUsed: .a11ySemantic,
                    focusChanged: false,
                    detail: "AXSelected=true applied on \(targetRef ?? "element")"
                )
            }
        }

        // Tier 2: Best-effort PID-directed CGEvent (no focus change).
        if focusPolicy == .backgroundOnly {
            guard let down = CGEvent(
                mouseEventSource: nil,
                mouseType: .leftMouseDown,
                mouseCursorPosition: point,
                mouseButton: .left
            ),
            let up = CGEvent(
                mouseEventSource: nil,
                mouseType: .leftMouseUp,
                mouseCursorPosition: point,
                mouseButton: .left
            ) else {
                throw DesktopCuaFailure(
                    code: .foregroundFocusRequired,
                    message: "Background click event could not be synthesized; retry with focusPolicy=\"allow_focus\".",
                    retryable: true,
                    windowId: window.windowId
                )
            }
            tagSyntheticEvent(down, cursorLocation: point)
            tagSyntheticEvent(up, cursorLocation: point)
            down.postToPid(window.pid)
            up.postToPid(window.pid)
            return ActionResult(
                ok: true,
                action: .click,
                windowId: window.windowId,
                tierUsed: .backgroundEvent,
                focusChanged: false
            )
        }

        // Tier 3: Foreground activation + HID event tap (explicit allow_focus only).
        try activateWindowAndVerify(window: window)
        guard let down = CGEvent(
            mouseEventSource: nil,
            mouseType: .leftMouseDown,
            mouseCursorPosition: point,
            mouseButton: .left
        ),
        let up = CGEvent(
            mouseEventSource: nil,
            mouseType: .leftMouseUp,
            mouseCursorPosition: point,
            mouseButton: .left
        ) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to construct mouse click events.",
                retryable: true,
                windowId: window.windowId
            )
        }
        tagSyntheticEvent(down, cursorLocation: point)
        tagSyntheticEvent(up, cursorLocation: point)
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        return ActionResult(
            ok: true,
            action: .click,
            windowId: window.windowId,
            tierUsed: .foregroundInput,
            focusChanged: true
        )
    }

    private func executeDoubleClick(
        window: WindowInfo,
        point: CGPoint,
        focusPolicy: DesktopCuaFocusPolicy
    ) throws -> ActionResult {
        if focusPolicy == .allowFocus {
            try activateWindowAndVerify(window: window)
        }
        for clickState in Int64(1)...Int64(2) {
            guard let down = CGEvent(
                mouseEventSource: nil,
                mouseType: .leftMouseDown,
                mouseCursorPosition: point,
                mouseButton: .left
            ),
            let up = CGEvent(
                mouseEventSource: nil,
                mouseType: .leftMouseUp,
                mouseCursorPosition: point,
                mouseButton: .left
            ) else {
                throw DesktopCuaFailure(
                    code: .helperUnavailable,
                    message: "Failed to construct double-click events.",
                    retryable: true,
                    windowId: window.windowId
                )
            }
            down.setIntegerValueField(.mouseEventClickState, value: clickState)
            up.setIntegerValueField(.mouseEventClickState, value: clickState)
            tagSyntheticEvent(down, cursorLocation: point)
            tagSyntheticEvent(up, cursorLocation: point)
            if focusPolicy == .allowFocus {
                down.post(tap: .cghidEventTap)
                up.post(tap: .cghidEventTap)
            } else {
                down.postToPid(window.pid)
                up.postToPid(window.pid)
            }
        }
        return ActionResult(
            ok: true,
            action: .doubleClick,
            windowId: window.windowId,
            tierUsed: focusPolicy == .allowFocus ? .foregroundInput : .backgroundEvent,
            focusChanged: focusPolicy == .allowFocus
        )
    }

    private func executeRightClick(
        window: WindowInfo,
        axElement: AXUIElement?,
        targetRef: String?,
        point: CGPoint,
        focusPolicy: DesktopCuaFocusPolicy
    ) throws -> ActionResult {
        if let el = axElement,
           AXUIElementPerformAction(el, kAXShowMenuAction as CFString) == .success {
            return ActionResult(
                ok: true,
                action: .rightClick,
                windowId: window.windowId,
                tierUsed: .a11ySemantic,
                focusChanged: false,
                detail: "AXShowMenu executed on \(targetRef ?? "element")"
            )
        }
        if focusPolicy == .allowFocus {
            try activateWindowAndVerify(window: window)
        }
        guard let down = CGEvent(
            mouseEventSource: nil,
            mouseType: .rightMouseDown,
            mouseCursorPosition: point,
            mouseButton: .right
        ),
        let up = CGEvent(
            mouseEventSource: nil,
            mouseType: .rightMouseUp,
            mouseCursorPosition: point,
            mouseButton: .right
        ) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to construct right-click events.",
                retryable: true,
                windowId: window.windowId
            )
        }
        tagSyntheticEvent(down, cursorLocation: point)
        tagSyntheticEvent(up, cursorLocation: point)
        if focusPolicy == .allowFocus {
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        } else {
            down.postToPid(window.pid)
            up.postToPid(window.pid)
        }
        return ActionResult(
            ok: true,
            action: .rightClick,
            windowId: window.windowId,
            tierUsed: focusPolicy == .allowFocus ? .foregroundInput : .backgroundEvent,
            focusChanged: focusPolicy == .allowFocus
        )
    }

    private func executeMove(
        window: WindowInfo,
        point: CGPoint,
        focusPolicy: DesktopCuaFocusPolicy
    ) throws -> ActionResult {
        let foreground = (focusPolicy == .allowFocus)
        if foreground {
            try activateWindowAndVerify(window: window)
        }
        guard let moveEvent = CGEvent(
            mouseEventSource: nil,
            mouseType: .mouseMoved,
            mouseCursorPosition: point,
            mouseButton: .left
        ) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to construct mouse move event.",
                retryable: true,
                windowId: window.windowId
            )
        }
        tagSyntheticEvent(moveEvent, cursorLocation: point)
        if foreground {
            moveEvent.post(tap: .cghidEventTap)
        } else {
            moveEvent.postToPid(window.pid)
        }
        return ActionResult(
            ok: true,
            action: .move,
            windowId: window.windowId,
            tierUsed: foreground ? .foregroundInput : .backgroundEvent,
            focusChanged: foreground
        )
    }

    private func executeDrag(
        window: WindowInfo,
        from startPoint: CGPoint,
        to endPoint: CGPoint,
        focusPolicy: DesktopCuaFocusPolicy
    ) throws -> ActionResult {
        let foreground = (focusPolicy == .allowFocus)
        if foreground {
            try activateWindowAndVerify(window: window)
        }

        let postEvent: (CGEvent, CGPoint) -> Void = { event, location in
            self.tagSyntheticEvent(event, cursorLocation: location)
            if foreground {
                event.post(tap: .cghidEventTap)
            } else {
                event.postToPid(window.pid)
            }
        }

        guard let down = CGEvent(
            mouseEventSource: nil,
            mouseType: .leftMouseDown,
            mouseCursorPosition: startPoint,
            mouseButton: .left
        ) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to construct mouse down event for drag.",
                retryable: true,
                windowId: window.windowId
            )
        }
        postEvent(down, startPoint)
        Thread.sleep(forTimeInterval: 0.015)

        let steps = 8
        let startX = Double(startPoint.x)
        let startY = Double(startPoint.y)
        let deltaX = Double(endPoint.x) - startX
        let deltaY = Double(endPoint.y) - startY

        for step in 1...steps {
            if preemptionGuard.isArmed {
                pollHidFallbackIfNeeded()
                do {
                    try preemptionGuard.assertNotPreempted(windowId: window.windowId)
                } catch {
                    let prevT = Double(step - 1) / Double(steps)
                    let releasePt = CGPoint(x: startX + deltaX * prevT, y: startY + deltaY * prevT)
                    if let releaseUp = CGEvent(
                        mouseEventSource: nil,
                        mouseType: .leftMouseUp,
                        mouseCursorPosition: releasePt,
                        mouseButton: .left
                    ) {
                        postEvent(releaseUp, releasePt)
                    }
                    throw error
                }
            }

            let t = Double(step) / Double(steps)
            let stepPoint = CGPoint(x: startX + deltaX * t, y: startY + deltaY * t)
            if let dragEvent = CGEvent(
                mouseEventSource: nil,
                mouseType: .leftMouseDragged,
                mouseCursorPosition: stepPoint,
                mouseButton: .left
            ) {
                postEvent(dragEvent, stepPoint)
            }
            Thread.sleep(forTimeInterval: 0.01)
        }

        guard let up = CGEvent(
            mouseEventSource: nil,
            mouseType: .leftMouseUp,
            mouseCursorPosition: endPoint,
            mouseButton: .left
        ) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to construct mouse up event for drag.",
                retryable: true,
                windowId: window.windowId
            )
        }
        postEvent(up, endPoint)

        return ActionResult(
            ok: true,
            action: .drag,
            windowId: window.windowId,
            tierUsed: foreground ? .foregroundInput : .backgroundEvent,
            focusChanged: foreground
        )
    }

    private func executeSetValue(
        window: WindowInfo,
        axElement: AXUIElement?,
        targetRef: String?,
        point: CGPoint?,
        text: String,
        focusPolicy: DesktopCuaFocusPolicy
    ) throws -> ActionResult {
        // Tier 1: AXSetValue (true background, zero focus steal).
        if let el = axElement {
            if isAXElementSecure(el) {
                throw DesktopCuaFailure(
                    code: .passwordFieldBlocked,
                    message: "Typing into secure/password fields via desktop CUA is blocked.",
                    retryable: false,
                    windowId: window.windowId,
                    target: targetRef
                )
            }
            var settable: DarwinBoolean = false
            let checkErr = AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
            if checkErr == .success && settable.boolValue {
                let setErr = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFTypeRef)
                if setErr == .success {
                    return ActionResult(
                        ok: true,
                        action: .setValue,
                        windowId: window.windowId,
                        tierUsed: .a11ySemantic,
                        focusChanged: false,
                        detail: "AXValue updated on \(targetRef ?? "element")"
                    )
                }
            }
        }

        guard focusPolicy == .allowFocus else {
            throw DesktopCuaFailure(
                code: .foregroundFocusRequired,
                message: "Target control does not support background AXSetValue; retry with focusPolicy=\"allow_focus\".",
                retryable: true,
                windowId: window.windowId,
                target: targetRef
            )
        }

        try activateWindowAndVerify(window: window)
        focusTargetElementOrPoint(axElement: axElement, point: point)
        try assertFocusedElementNotSecure(pid: window.pid, windowId: window.windowId, targetRef: targetRef)
        try postKeyCombo(keyCode: 0x00, flags: .maskCommand, pid: window.pid, foreground: true) // Cmd+A
        try pasteViaTransientPasteboard(text: text)
        return ActionResult(
            ok: true,
            action: .setValue,
            windowId: window.windowId,
            tierUsed: .foregroundInput,
            focusChanged: true
        )
    }

    private func executeTypeText(
        window: WindowInfo,
        axElement: AXUIElement?,
        targetRef: String?,
        point: CGPoint?,
        text: String,
        focusPolicy: DesktopCuaFocusPolicy
    ) throws -> ActionResult {
        let utf16Units = Array(text.utf16)
        let containsNonAscii = text.unicodeScalars.contains { !$0.isASCII }
        let isLongOrCjk = containsNonAscii || utf16Units.count > 24

        // Tier 3 explicitly requested for long/CJK text: activate + transient pasteboard Cmd+V.
        if focusPolicy == .allowFocus && isLongOrCjk {
            try activateWindowAndVerify(window: window)
            focusTargetElementOrPoint(axElement: axElement, point: point)
            try assertFocusedElementNotSecure(pid: window.pid, windowId: window.windowId, targetRef: targetRef)
            try pasteViaTransientPasteboard(text: text)
            return ActionResult(
                ok: true,
                action: .typeText,
                windowId: window.windowId,
                tierUsed: .foregroundInput,
                focusChanged: true
            )
        }

        // Tier 1: Background AX selectedText / value write when element supports it.
        if let el = axElement, focusPolicy == .backgroundOnly {
            if isAXElementSecure(el) {
                throw DesktopCuaFailure(
                    code: .passwordFieldBlocked,
                    message: "Typing into secure/password fields via desktop CUA is blocked.",
                    retryable: false,
                    windowId: window.windowId,
                    target: targetRef
                )
            }
            var settable: DarwinBoolean = false
            if AXUIElementIsAttributeSettable(el, kAXSelectedTextAttribute as CFString, &settable) == .success,
               settable.boolValue,
               AXUIElementSetAttributeValue(el, kAXSelectedTextAttribute as CFString, text as CFTypeRef) == .success {
                return ActionResult(
                    ok: true,
                    action: .typeText,
                    windowId: window.windowId,
                    tierUsed: .a11ySemantic,
                    focusChanged: false
                )
            }
            var valueSettable: DarwinBoolean = false
            if AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &valueSettable) == .success,
               valueSettable.boolValue {
                let existing = axValueString(el) ?? ""
                let combined = existing + text
                if AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, combined as CFTypeRef) == .success {
                    return ActionResult(
                        ok: true,
                        action: .typeText,
                        windowId: window.windowId,
                        tierUsed: .a11ySemantic,
                        focusChanged: false
                    )
                }
            }
        }

        // Tier 2: Chunked Unicode CGEventPostToPid (<= 8 UTF-16 code units per event).
        if focusPolicy == .backgroundOnly {
            try assertFocusedElementNotSecure(pid: window.pid, windowId: window.windowId, targetRef: targetRef)
            let beforeValue = axElement.flatMap { axValueString($0) }
            try postChunkedUnicode(utf16Units, pid: window.pid, foreground: false)

            // Post-verify when we hold an AX element handle: if unchanged on CJK/long input, report focus required.
            if let el = axElement, let prev = beforeValue, isLongOrCjk {
                Thread.sleep(forTimeInterval: 0.04)
                if axValueString(el) == prev {
                    throw DesktopCuaFailure(
                        code: .foregroundFocusRequired,
                        message: "Background Unicode event was not accepted by target control; retry with focusPolicy=\"allow_focus\".",
                        retryable: true,
                        windowId: window.windowId,
                        target: targetRef
                    )
                }
            }
            return ActionResult(
                ok: true,
                action: .typeText,
                windowId: window.windowId,
                tierUsed: .backgroundEvent,
                focusChanged: false
            )
        }

        // Tier 3: Explicit allow_focus for short ASCII text.
        try activateWindowAndVerify(window: window)
        focusTargetElementOrPoint(axElement: axElement, point: point)
        try assertFocusedElementNotSecure(pid: window.pid, windowId: window.windowId, targetRef: targetRef)
        try postChunkedUnicode(utf16Units, pid: window.pid, foreground: true)
        return ActionResult(
            ok: true,
            action: .typeText,
            windowId: window.windowId,
            tierUsed: .foregroundInput,
            focusChanged: true
        )
    }

    private func executePressKey(
        window: WindowInfo,
        keys: [String],
        focusPolicy: DesktopCuaFocusPolicy
    ) throws -> ActionResult {
        guard !keys.isEmpty else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "keys must contain at least one key name.",
                retryable: false,
                windowId: window.windowId
            )
        }

        var flags: CGEventFlags = []
        var primaryKey: CGKeyCode?

        for key in keys {
            let lower = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            switch lower {
            case "meta", "cmd", "command", "super":
                flags.insert(.maskCommand)
            case "ctrl", "control":
                flags.insert(.maskControl)
            case "alt", "option", "opt":
                flags.insert(.maskAlternate)
            case "shift":
                flags.insert(.maskShift)
            default:
                guard let mapped = MacOSDriver.virtualKeyCode(for: lower) else {
                    throw DesktopCuaFailure(
                        code: .helperUnavailable,
                        message: "Unsupported key name: \(key)",
                        retryable: false,
                        windowId: window.windowId
                    )
                }
                primaryKey = mapped
            }
        }

        guard let keyCode = primaryKey else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "press_key requires a non-modifier primary key.",
                retryable: false,
                windowId: window.windowId
            )
        }

        let foreground = (focusPolicy == .allowFocus)
        if foreground {
            try activateWindowAndVerify(window: window)
        }
        try postKeyCombo(keyCode: keyCode, flags: flags, pid: window.pid, foreground: foreground)
        return ActionResult(
            ok: true,
            action: .pressKey,
            windowId: window.windowId,
            tierUsed: foreground ? .foregroundInput : .backgroundEvent,
            focusChanged: foreground
        )
    }

    private func findEnclosingScrollBar(from element: AXUIElement, horizontal: Bool) -> AXUIElement? {
        let barAttr = (horizontal ? kAXHorizontalScrollBarAttribute : kAXVerticalScrollBarAttribute) as CFString
        var cursor: AXUIElement? = element
        for _ in 0..<8 {
            guard let el = cursor else { break }
            if axStringAttribute(el, kAXRoleAttribute) == "AXScrollBar" {
                return el
            }
            var barRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, barAttr, &barRef) == .success,
               let unwrapped = barRef,
               CFGetTypeID(unwrapped) == AXUIElementGetTypeID() {
                return (unwrapped as! AXUIElement)
            }
            var parentRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &parentRef) == .success,
               let unwrappedParent = parentRef,
               CFGetTypeID(unwrappedParent) == AXUIElementGetTypeID() {
                cursor = (unwrappedParent as! AXUIElement)
            } else {
                break
            }
        }
        return nil
    }

    private func executeScroll(
        window: WindowInfo,
        axElement: AXUIElement?,
        targetRef: String?,
        point: CGPoint,
        direction: DesktopCuaScrollDirection,
        amount: Int,
        focusPolicy: DesktopCuaFocusPolicy
    ) throws -> ActionResult {
        // Tier 1: Background AX scroll via AXScrollBar value/increment or AXScrollToVisible (zero focus steal).
        if let el = axElement {
            let horizontal = (direction == .left || direction == .right)
            if let scrollBar = findEnclosingScrollBar(from: el, horizontal: horizontal) {
                var valSettable: DarwinBoolean = false
                if AXUIElementIsAttributeSettable(scrollBar, kAXValueAttribute as CFString, &valSettable) == .success,
                   valSettable.boolValue {
                    var currentValRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(scrollBar, kAXValueAttribute as CFString, &currentValRef) == .success,
                       let num = currentValRef as? NSNumber {
                        let cur = num.doubleValue
                        let deltaFraction = min(0.8, max(0.05, Double(amount) / 1000.0))
                        let signedDelta = (direction == .down || direction == .right) ? deltaFraction : -deltaFraction
                        let nextVal = min(1.0, max(0.0, cur + signedDelta))
                        if AXUIElementSetAttributeValue(scrollBar, kAXValueAttribute as CFString, NSNumber(value: nextVal)) == .success {
                            return ActionResult(
                                ok: true,
                                action: .scroll,
                                windowId: window.windowId,
                                tierUsed: .a11ySemantic,
                                focusChanged: false,
                                detail: "AXScrollBar value updated on \(targetRef ?? "element")"
                            )
                        }
                    }
                }
                let stepAction: CFString = (direction == .down || direction == .right)
                    ? (kAXIncrementAction as CFString)
                    : (kAXDecrementAction as CFString)
                if AXUIElementPerformAction(scrollBar, stepAction) == .success {
                    return ActionResult(
                        ok: true,
                        action: .scroll,
                        windowId: window.windowId,
                        tierUsed: .a11ySemantic,
                        focusChanged: false,
                        detail: "AXScrollBar step action executed on \(targetRef ?? "element")"
                    )
                }
            }
            if AXUIElementPerformAction(el, "AXScrollToVisible" as CFString) == .success {
                return ActionResult(
                    ok: true,
                    action: .scroll,
                    windowId: window.windowId,
                    tierUsed: .a11ySemantic,
                    focusChanged: false,
                    detail: "AXScrollToVisible executed on \(targetRef ?? "element")"
                )
            }
        }

        let clamped = Int32(min(max(amount, 1), 20_000))
        let wheel1: Int32
        let wheel2: Int32
        switch direction {
        case .up:
            wheel1 = clamped
            wheel2 = 0
        case .down:
            wheel1 = -clamped
            wheel2 = 0
        case .left:
            wheel1 = 0
            wheel2 = clamped
        case .right:
            wheel1 = 0
            wheel2 = -clamped
        }

        let foreground = (focusPolicy == .allowFocus)
        if foreground {
            try activateWindowAndVerify(window: window)
        }

        guard let scrollEvent = CGEvent(
            scrollWheelEvent2Source: nil,
            units: .pixel,
            wheelCount: 2,
            wheel1: wheel1,
            wheel2: wheel2,
            wheel3: 0
        ) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to construct scroll wheel event.",
                retryable: true,
                windowId: window.windowId
            )
        }
        scrollEvent.location = point
        tagSyntheticEvent(scrollEvent, cursorLocation: point)
        if foreground {
            scrollEvent.post(tap: .cghidEventTap)
        } else {
            scrollEvent.postToPid(window.pid)
        }

        return ActionResult(
            ok: true,
            action: .scroll,
            windowId: window.windowId,
            tierUsed: foreground ? .foregroundInput : .backgroundEvent,
            focusChanged: foreground
        )
    }

    private func displayId(for bounds: Rect) -> CGDirectDisplayID {
        let center = CGPoint(x: bounds.x + bounds.width / 2.0, y: bounds.y + bounds.height / 2.0)
        var did: CGDirectDisplayID = CGMainDisplayID()
        var count: UInt32 = 0
        if CGGetDisplaysWithPoint(center, 1, &did, &count) == .success, count > 0 {
            return did
        }
        return CGMainDisplayID()
    }

    private func visibleWorkAreaCG(for targetBounds: Rect) -> Rect? {
        let screens = NSScreen.screens
        guard let primaryHeight = screens.first?.frame.height, primaryHeight > 0 else {
            return nil
        }
        let targetCenter = CGPoint(
            x: targetBounds.x + targetBounds.width / 2.0,
            y: targetBounds.y + targetBounds.height / 2.0
        )
        var bestArea: Rect?
        for screen in screens {
            let f = screen.frame
            let cgFrame = Rect(
                x: Double(f.minX),
                y: Double(primaryHeight - f.maxY),
                width: Double(f.width),
                height: Double(f.height)
            )
            let vf = screen.visibleFrame
            let cgVisible = Rect(
                x: Double(vf.minX),
                y: Double(primaryHeight - vf.maxY),
                width: Double(vf.width),
                height: Double(vf.height)
            )
            if Double(targetCenter.x) >= cgFrame.x
                && Double(targetCenter.x) <= cgFrame.x + cgFrame.width
                && Double(targetCenter.y) >= cgFrame.y
                && Double(targetCenter.y) <= cgFrame.y + cgFrame.height {
                return cgVisible
            }
            if bestArea == nil {
                bestArea = cgVisible
            }
        }
        return bestArea
    }

    private func executeMoveResize(window: WindowInfo, isOnScreen: Bool, bounds: Rect) throws -> ActionResult {
        let axApp = AXUIElementCreateApplication(window.pid)
        _ = AXUIElementSetMessagingTimeout(axApp, 2.0)
        guard let axWindow = findAXWindow(axApp: axApp, targetTitle: window.title, targetBounds: window.bounds) else {
            if !isOnScreen {
                throw DesktopCuaFailure(
                    code: .windowNotFound,
                    message: "Target window \(window.windowId) is on an inactive or fullscreen macOS Space where Accessibility cannot resolve it for move_resize. Call action \"focus\" first (or operate from a regular Desktop Space) and retry.",
                    retryable: true,
                    detail: "kAXWindowsAttribute only exposes windows on the currently active macOS Space (isOnScreen=false).",
                    windowId: window.windowId
                )
            }
            throw DesktopCuaFailure(
                code: .windowNotFound,
                message: "Unable to resolve AX window for move_resize.",
                retryable: true,
                windowId: window.windowId
            )
        }

        // Check AXFullScreen before writing attributes so fullscreen windows return structured WINDOW_FULLSCREEN.
        let isFullScreen = axBoolAttribute(axWindow, "AXFullScreen") ?? false
        if isFullScreen {
            _ = try MoveResizeStatusGuard.validateMoveResize(
                positionErrorRaw: -25205,
                sizeErrorRaw: nil,
                windowId: window.windowId,
                isFullScreen: true
            )
        }

        var posSettableFlag: DarwinBoolean = true
        let posCheckErr = AXUIElementIsAttributeSettable(axWindow, kAXPositionAttribute as CFString, &posSettableFlag)
        let positionSettable = (posCheckErr == .success) ? posSettableFlag.boolValue : true

        var sizeSettableFlag: DarwinBoolean = true
        let sizeCheckErr = AXUIElementIsAttributeSettable(axWindow, kAXSizeAttribute as CFString, &sizeSettableFlag)
        let sizeSettable = (sizeCheckErr == .success) ? sizeSettableFlag.boolValue : true

        let liveCurrentBounds: Rect
        if let curPos = axPointAttribute(axWindow, kAXPositionAttribute),
           let curSize = axSizeAttribute(axWindow, kAXSizeAttribute) {
            liveCurrentBounds = Rect(
                x: Double(curPos.x),
                y: Double(curPos.y),
                width: max(0, Double(curSize.width)),
                height: max(0, Double(curSize.height))
            )
        } else {
            liveCurrentBounds = window.bounds
        }

        let skipSize = !sizeSettable || MoveResizeStatusGuard.shouldSkipSizeWrite(
            currentBounds: liveCurrentBounds,
            targetBounds: bounds
        )
        let crossingDisplays = displayId(for: liveCurrentBounds) != displayId(for: bounds)
        let sizeFirst = !skipSize && MoveResizeStatusGuard.shouldOrderSizeBeforePosition(
            currentBounds: liveCurrentBounds,
            targetBounds: bounds,
            crossingDisplays: crossingDisplays
        )

        var origin = CGPoint(x: bounds.x, y: bounds.y)
        guard let posVal = AXValueCreate(.cgPoint, &origin) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to construct AXValue for move_resize on window \(window.windowId).",
                retryable: true,
                windowId: window.windowId
            )
        }

        let writeSize = { () throws -> Int32 in
            var size = CGSize(width: bounds.width, height: bounds.height)
            guard let sizeVal = AXValueCreate(.cgSize, &size) else {
                throw DesktopCuaFailure(
                    code: .helperUnavailable,
                    message: "Failed to construct AXValue for move_resize on window \(window.windowId).",
                    retryable: true,
                    windowId: window.windowId
                )
            }
            return AXUIElementSetAttributeValue(axWindow, kAXSizeAttribute as CFString, sizeVal).rawValue
        }

        let posErrRaw: Int32
        let sizeErrRaw: Int32?

        if sizeFirst {
            // Shrinking or crossing displays: apply size -> position -> size so macOS doesn't clamp prematurely.
            _ = try writeSize()
            posErrRaw = positionSettable
                ? AXUIElementSetAttributeValue(axWindow, kAXPositionAttribute as CFString, posVal).rawValue
                : -25205
            sizeErrRaw = try writeSize()
        } else {
            posErrRaw = positionSettable
                ? AXUIElementSetAttributeValue(axWindow, kAXPositionAttribute as CFString, posVal).rawValue
                : -25205
            sizeErrRaw = skipSize ? nil : try writeSize()
        }

        // Post-read live bounds to detect WindowServer clamped convergence within ±8pt.
        let postPos = axPointAttribute(axWindow, kAXPositionAttribute)
        let postSize = axSizeAttribute(axWindow, kAXSizeAttribute)
        let actualBounds: Rect?
        if let p = postPos, let s = postSize {
            actualBounds = Rect(
                x: Double(p.x),
                y: Double(p.y),
                width: max(0, Double(s.width)),
                height: max(0, Double(s.height))
            )
        } else {
            actualBounds = nil
        }

        let clampedTargetBounds: Rect?
        if let workArea = visibleWorkAreaCG(for: bounds) {
            let effW = actualBounds?.width ?? bounds.width
            let effH = actualBounds?.height ?? bounds.height
            clampedTargetBounds = MoveResizeStatusGuard.clampBoundsToWorkArea(
                target: bounds,
                actualSize: (width: effW, height: effH),
                workArea: workArea
            )
        } else {
            clampedTargetBounds = nil
        }

        let outcome = try MoveResizeStatusGuard.validateMoveResize(
            positionErrorRaw: posErrRaw,
            sizeErrorRaw: sizeErrRaw,
            windowId: window.windowId,
            isFullScreen: false,
            positionSettable: positionSettable,
            sizeSettable: sizeSettable,
            targetBounds: bounds,
            actualBounds: actualBounds,
            clampedTargetBounds: clampedTargetBounds
        )

        var detail: String? = nil
        if case .positionAppliedAspectLocked(let errRaw) = outcome {
            let ax = Int((actualBounds?.x ?? bounds.x).rounded())
            let ay = Int((actualBounds?.y ?? bounds.y).rounded())
            let aw = Int((actualBounds?.width ?? liveCurrentBounds.width).rounded())
            let ah = Int((actualBounds?.height ?? liveCurrentBounds.height).rounded())
            detail = "Moved window (aspect-locked size AXError=\(errRaw)); actual bounds=(\(ax),\(ay),\(aw),\(ah))"
        } else if case .clampedConverged(let pErr, let sErr) = outcome {
            let ax = Int((actualBounds?.x ?? bounds.x).rounded())
            let ay = Int((actualBounds?.y ?? bounds.y).rounded())
            let aw = Int((actualBounds?.width ?? bounds.width).rounded())
            let ah = Int((actualBounds?.height ?? bounds.height).rounded())
            detail = "Moved/resized window (clamped AXError pos=\(pErr), size=\(sErr.map(String.init) ?? "skipped")); actual bounds=(\(ax),\(ay),\(aw),\(ah))"
        } else if case .positionAppliedSizeSkipped = outcome {
            detail = sizeSettable
                ? "Moved window (size unchanged within 2pt)"
                : "Moved window (size not settable)"
        }

        return ActionResult(
            ok: true,
            action: .moveResize,
            windowId: window.windowId,
            tierUsed: .windowApi,
            focusChanged: false,
            detail: detail
        )
    }

    private func executeLaunchApp(params: ActionParams) throws -> ActionResult {
        guard let appId = params.appId?.trimmingCharacters(in: .whitespacesAndNewlines), !appId.isEmpty else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "appId is required for launch_app.",
                retryable: false
            )
        }
        if HardDenylist.isDenylistedAppId(appId) {
            throw DesktopCuaFailure(
                code: .appDenylisted,
                message: "Target application is blocked by the immutable desktop CUA security denylist.",
                retryable: false,
                appId: normalizeDesktopCuaAppId(appId)
            )
        }

        let appURL: URL
        if let byBundle = NSWorkspace.shared.urlForApplication(withBundleIdentifier: appId) {
            appURL = byBundle
        } else if appId.hasPrefix("/"), FileManager.default.fileExists(atPath: appId) {
            appURL = URL(fileURLWithPath: appId)
        } else {
            throw DesktopCuaFailure(
                code: .windowNotFound,
                message: "Application \(appId) could not be resolved on macOS.",
                retryable: false,
                appId: appId
            )
        }

        let activates = (params.focusPolicy == .allowFocus)
        let config = NSWorkspace.OpenConfiguration()
        config.activates = activates

        let sem = DispatchSemaphore(value: 0)
        let launchErrorBox = LockedBox<Error?>(nil)
        NSWorkspace.shared.openApplication(at: appURL, configuration: config) { _, error in
            launchErrorBox.set(error)
            sem.signal()
        }
        let waitRes = sem.wait(timeout: .now() + .seconds(10))
        if waitRes == .timedOut {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Timed out launching application \(appId).",
                retryable: true,
                appId: appId
            )
        }
        if let error = launchErrorBox.get() {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to launch application \(appId).",
                retryable: true,
                detail: error.localizedDescription,
                appId: appId
            )
        }

        return ActionResult(
            ok: true,
            action: .launchApp,
            windowId: nil,
            tierUsed: .windowApi,
            focusChanged: activates,
            detail: "Launched \(appId)"
        )
    }

    // MARK: - Input, Focus & Pasteboard Helpers

    private func activateWindowAndVerify(window: WindowInfo, isOnScreen: Bool = true) throws {
        guard let app = NSRunningApplication(processIdentifier: window.pid) else {
            throw DesktopCuaFailure(
                code: .windowNotFound,
                message: "Target process \(window.pid) is no longer running.",
                retryable: true,
                windowId: window.windowId
            )
        }

        let axApp = AXUIElementCreateApplication(window.pid)
        _ = AXUIElementSetMessagingTimeout(axApp, 1.5)

        let raiseTargetAXWindow: () -> Bool = {
            guard let axWin = self.findAXWindow(axApp: axApp, targetTitle: window.title, targetBounds: window.bounds) else {
                return false
            }
            if window.minimized {
                _ = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, false as CFTypeRef)
            }
            _ = AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
            _ = AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
            return true
        }

        let prepareAndRaise: () -> Void = {
            _ = raiseTargetAXWindow()
        }

        let postActivateRaise: () -> Void = {
            // Re-query findAXWindow AFTER activation succeeds so inactive-Space windows become
            // visible in kAXWindowsAttribute and receive kAXRaiseAction + kAXMainAttribute=true.
            if raiseTargetAXWindow() {
                return
            }
            if !isOnScreen {
                for _ in 0..<5 {
                    WindowActivationGuard.pumpRunLoopSleep(0.02)
                    if raiseTargetAXWindow() {
                        return
                    }
                }
            }
        }

        let setAXFrontmost: () -> Void = {
            _ = AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }

        let activatePrimary: () -> Void = {
            // Avoid NSApplication.shared.yieldActivation from a headless LSUIElement helper;
            // use direct NSRunningApplication activation paired with AXFrontmost.
            _ = app.activate(options: [.activateIgnoringOtherApps])
        }

        let activateFallback: () -> Void = {
            _ = app.activate(options: [.activateIgnoringOtherApps])
            if let appURL = app.bundleURL ?? app.executableURL {
                let config = NSWorkspace.OpenConfiguration()
                config.activates = true
                let sem = DispatchSemaphore(value: 0)
                NSWorkspace.shared.openApplication(at: appURL, configuration: config) { _, _ in
                    sem.signal()
                }
                _ = sem.wait(timeout: .now() + .milliseconds(250))
            }
        }

        let maxPolls = isOnScreen
            ? WindowActivationGuard.defaultMaxPollAttempts
            : WindowActivationGuard.defaultCrossSpaceMaxPollAttempts

        try WindowActivationGuard.activateAndVerify(
            targetPid: window.pid,
            windowId: window.windowId,
            maxPollAttempts: maxPolls,
            frontmostPid: { self.queryLiveFrontmostPid() },
            prepareAndRaiseWindow: prepareAndRaise,
            setAXFrontmost: setAXFrontmost,
            activatePrimary: activatePrimary,
            activateFallback: activateFallback,
            postActivateRaiseWindow: postActivateRaise
        )
    }

    private func focusTargetElementOrPoint(axElement: AXUIElement?, point: CGPoint?) {
        if let el = axElement {
            let err = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, true as CFTypeRef)
            if err == .success {
                Thread.sleep(forTimeInterval: 0.02)
                return
            }
        }
        guard let pt = point else { return }
        if let down = CGEvent(
            mouseEventSource: nil,
            mouseType: .leftMouseDown,
            mouseCursorPosition: pt,
            mouseButton: .left
        ),
        let up = CGEvent(
            mouseEventSource: nil,
            mouseType: .leftMouseUp,
            mouseCursorPosition: pt,
            mouseButton: .left
        ) {
            tagSyntheticEvent(down, cursorLocation: pt)
            tagSyntheticEvent(up, cursorLocation: pt)
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.03)
        }
    }

    private func postChunkedUnicode(_ units: [UniChar], pid: pid_t, foreground: Bool) throws {
        guard !units.isEmpty else { return }
        let chunkSize = 8
        var offset = 0
        while offset < units.count {
            let end = min(offset + chunkSize, units.count)
            let chunk = Array(units[offset..<end])
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
                throw DesktopCuaFailure(
                    code: .helperUnavailable,
                    message: "Failed to construct Unicode keyboard event.",
                    retryable: true
                )
            }
            tagSyntheticEvent(down)
            tagSyntheticEvent(up)
            chunk.withUnsafeBufferPointer { ptr in
                down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: ptr.baseAddress)
                up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: ptr.baseAddress)
            }
            if foreground {
                down.post(tap: .cghidEventTap)
                up.post(tap: .cghidEventTap)
            } else {
                down.postToPid(pid)
                up.postToPid(pid)
            }
            offset = end
        }
    }

    private func postKeyCombo(keyCode: CGKeyCode, flags: CGEventFlags, pid: pid_t, foreground: Bool) throws {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to construct keyboard shortcut event.",
                retryable: true
            )
        }
        down.flags = flags
        up.flags = flags
        tagSyntheticEvent(down)
        tagSyntheticEvent(up)
        if foreground {
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        } else {
            down.postToPid(pid)
            up.postToPid(pid)
        }
    }

    /// Pastes text into the foreground app using `NSPasteboard.general` marked with
    /// `org.nspasteboard.TransientType` and `org.nspasteboard.ConcealedType`, then restores
    /// the prior clipboard contents (capped at 4 MiB, skipping large binary/file-promise UTIs).
    private func pasteViaTransientPasteboard(text: String) throws {
        let pasteboard = NSPasteboard.general
        var rawItems: [[PasteboardSnapshotFilter.Representation]] = []
        var budgetRemaining = PasteboardSnapshotFilter.defaultMaxSavedBytes
        if let existing = pasteboard.pasteboardItems {
            for item in existing {
                if budgetRemaining <= 0 { break }
                var representations: [PasteboardSnapshotFilter.Representation] = []
                for type in item.types {
                    if PasteboardSnapshotFilter.shouldSkipType(type.rawValue) {
                        continue
                    }
                    if let data = item.data(forType: type), data.count <= budgetRemaining {
                        representations.append(
                            PasteboardSnapshotFilter.Representation(
                                typeIdentifier: type.rawValue,
                                data: data
                            )
                        )
                        budgetRemaining -= data.count
                    }
                }
                if !representations.isEmpty {
                    rawItems.append(representations)
                }
            }
        }
        let savedItems = PasteboardSnapshotFilter.filterItems(rawItems)

        let transientType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
        let concealedType = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")

        _ = pasteboard.clearContents()
        let tempItem = NSPasteboardItem()
        _ = tempItem.setString(text, forType: .string)
        _ = tempItem.setData(Data(), forType: transientType)
        _ = tempItem.setData(Data(), forType: concealedType)
        _ = pasteboard.writeObjects([tempItem])
        let expectedChangeCount = pasteboard.changeCount

        defer {
            if pasteboard.changeCount == expectedChangeCount {
                _ = pasteboard.clearContents()
                if !savedItems.isEmpty {
                    var restored: [NSPasteboardItem] = []
                    for representations in savedItems {
                        let item = NSPasteboardItem()
                        for rep in representations {
                            _ = item.setData(rep.data, forType: NSPasteboard.PasteboardType(rep.typeIdentifier))
                        }
                        restored.append(item)
                    }
                    _ = pasteboard.writeObjects(restored)
                }
            }
        }

        // Virtual key 0x09 == 'v' on macOS ANSI keyboard layout.
        try postKeyCombo(keyCode: 0x09, flags: .maskCommand, pid: 0, foreground: true)
        Thread.sleep(forTimeInterval: PasteboardSnapshotFilter.postPasteSettleInterval)
    }

    private func resolveGlobalPoint(_ pt: Point, window: WindowInfo) throws -> CGPoint {
        let space: ScreenshotCoordinateSpace
        if let shotId = pt.screenshotId, let recorded = cache.screenshotSpace(byId: shotId) {
            space = recorded
        } else {
            let fallbackImgW = max(1, Int((window.bounds.width * window.dpiScale).rounded()))
            let fallbackImgH = max(1, Int((window.bounds.height * window.dpiScale).rounded()))
            space = ScreenshotCoordinateSpace(
                screenshotId: pt.screenshotId ?? "fallback",
                windowId: window.windowId,
                windowBoundsLogical: window.bounds,
                imageSizePx: ImageSize(width: fallbackImgW, height: fallbackImgH),
                dpiScale: window.dpiScale
            )
        }
        return try Geometry.mapPointToGlobalLogical(point: pt, space: space)
    }

    private func resolveTargetGlobalPoint(
        params: ActionParams,
        window: WindowInfo,
        entry: CachedElementEntry?
    ) throws -> CGPoint {
        if let pt = params.point {
            return try resolveGlobalPoint(pt, window: window)
        }

        if let b = entry?.node.bounds {
            return CGPoint(
                x: window.bounds.x + b.x + b.width / 2.0,
                y: window.bounds.y + b.y + b.height / 2.0
            )
        }

        return CGPoint(
            x: window.bounds.x + window.bounds.width / 2.0,
            y: window.bounds.y + window.bounds.height / 2.0
        )
    }

    // MARK: - Live AX Validation & Attribute Helpers

    private func validateLiveAXElement(
        entry: CachedElementEntry,
        window: WindowInfo
    ) throws -> AXUIElement? {
        var liveRole: String?
        var liveBounds: Rect?
        var axEl: AXUIElement?

        if let handle = entry.nativeHandle,
           CFGetTypeID(handle) == AXUIElementGetTypeID() {
            let el = handle as! AXUIElement
            var elPid: pid_t = 0
            if AXUIElementGetPid(el, &elPid) == .success {
                if elPid != window.pid {
                    throw DesktopCuaFailure(
                        code: .staleElementRef,
                        message: "Element reference \(entry.ref) is stale or no longer matches verified bounds/role.",
                        retryable: true,
                        detail: "AX element PID \(elPid) does not match window PID \(window.pid).",
                        windowId: window.windowId,
                        target: entry.ref
                    )
                }
            }
            let rawRole = axStringAttribute(el, kAXRoleAttribute)
            let subrole = axStringAttribute(el, kAXSubroleAttribute)
            if let raw = rawRole {
                if raw == "AXSecureTextField" || subrole == "AXSecureTextField" || subrole == kAXSecureTextFieldSubrole {
                    liveRole = "secure_text_field"
                } else {
                    liveRole = normalizeAXRole(raw)
                }
            } else {
                throw DesktopCuaFailure(
                    code: .staleElementRef,
                    message: "Element reference \(entry.ref) is no longer accessible.",
                    retryable: true,
                    windowId: window.windowId,
                    target: entry.ref
                )
            }
            liveBounds = axBoundsRelativeToWindow(el, windowOrigin: window.bounds)
            axEl = el
        }

        try SnapshotCache.validateElementFreshness(
            entry: entry,
            livePid: window.pid,
            liveProcessStartTimeMs: window.processStartTimeMs,
            liveWindowId: window.windowId,
            liveRole: liveRole,
            liveBounds: liveBounds
        )
        return axEl
    }

    private func isAXElementSecure(_ element: AXUIElement) -> Bool {
        let rawRole = axStringAttribute(element, kAXRoleAttribute) ?? ""
        let subrole = axStringAttribute(element, kAXSubroleAttribute)
        return rawRole == "AXSecureTextField"
            || subrole == "AXSecureTextField"
            || subrole == kAXSecureTextFieldSubrole
    }

    private func queryFocusedAXElement(pid: pid_t) -> AXUIElement? {
        let axApp = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(axApp, 0.5)
        var appFocusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &appFocusedRef) == .success,
           let unwrapped = appFocusedRef,
           CFGetTypeID(unwrapped) == AXUIElementGetTypeID() {
            return (unwrapped as! AXUIElement)
        }

        let systemWide = AXUIElementCreateSystemWide()
        _ = AXUIElementSetMessagingTimeout(systemWide, 0.5)
        var sysFocusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(systemWide, kAXFocusedUIElementAttribute as CFString, &sysFocusedRef) == .success,
           let unwrapped = sysFocusedRef,
           CFGetTypeID(unwrapped) == AXUIElementGetTypeID() {
            return (unwrapped as! AXUIElement)
        }
        return nil
    }

    private func assertFocusedElementNotSecure(
        pid: pid_t,
        windowId: String,
        targetRef: String? = nil
    ) throws {
        guard let focusedEl = queryFocusedAXElement(pid: pid) else { return }
        let rawRole = axStringAttribute(focusedEl, kAXRoleAttribute)
        let subrole = axStringAttribute(focusedEl, kAXSubroleAttribute)
        let normalizedSubrole = (subrole == kAXSecureTextFieldSubrole) ? "AXSecureTextField" : subrole
        try FocusedElementSecurityGuard.assertFocusedElementNotSecure(
            role: rawRole,
            subrole: normalizedSubrole,
            windowId: windowId,
            target: targetRef
        )
    }

    private func focusedAXWindowHint(for pid: pid_t) -> FocusedAXWindowHint? {
        guard pid > 0, AXIsProcessTrusted() else { return nil }
        let axApp = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(axApp, 0.3)
        var focusedRef: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedRef)
        guard status == .success,
              let unwrapped = focusedRef,
              CFGetTypeID(unwrapped) == AXUIElementGetTypeID() else {
            return nil
        }
        let axWindow = unwrapped as! AXUIElement
        let title = axStringAttribute(axWindow, kAXTitleAttribute)
        let bounds: Rect?
        if let pos = axPointAttribute(axWindow, kAXPositionAttribute),
           let size = axSizeAttribute(axWindow, kAXSizeAttribute),
           size.width >= 2,
           size.height >= 2 {
            bounds = Rect(
                x: Double(pos.x),
                y: Double(pos.y),
                width: Double(size.width),
                height: Double(size.height)
            )
        } else {
            bounds = nil
        }
        if title == nil && bounds == nil {
            return nil
        }
        return FocusedAXWindowHint(title: title, bounds: bounds)
    }

    private func isWindowMinimizedViaAX(pid: pid_t, title: String, bounds: Rect) -> Bool {
        guard AXIsProcessTrusted() else { return false }
        let axApp = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(axApp, 0.3)
        guard let axWindow = findAXWindow(axApp: axApp, targetTitle: title, targetBounds: bounds) else {
            return false
        }
        return axBoolAttribute(axWindow, kAXMinimizedAttribute) ?? false
    }

    private func findAXWindow(axApp: AXUIElement, targetTitle: String, targetBounds: Rect) -> AXUIElement? {
        var windowsRef: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &windowsRef)
        guard status == .success, let rawArray = windowsRef as? [AnyObject] else {
            return nil
        }

        var candidates: [AXUIElement] = []
        for item in rawArray {
            if CFGetTypeID(item) == AXUIElementGetTypeID() {
                candidates.append(item as! AXUIElement)
            }
        }
        guard !candidates.isEmpty else { return nil }
        if candidates.count == 1 {
            return candidates[0]
        }

        var bestCandidate: AXUIElement?
        var bestScore = Double.infinity

        for candidate in candidates {
            let pos = axPointAttribute(candidate, kAXPositionAttribute)
            let size = axSizeAttribute(candidate, kAXSizeAttribute)
            let title = axStringAttribute(candidate, kAXTitleAttribute) ?? ""
            var score = 0.0
            if let p = pos, let s = size {
                score = abs(Double(p.x) - targetBounds.x)
                    + abs(Double(p.y) - targetBounds.y)
                    + abs(Double(s.width) - targetBounds.width)
                    + abs(Double(s.height) - targetBounds.height)
            } else {
                score = 10_000.0
            }
            if !targetTitle.isEmpty && title == targetTitle {
                score -= 2.0
            }
            if score < bestScore {
                bestScore = score
                bestCandidate = candidate
            }
        }
        return bestCandidate ?? candidates[0]
    }

    private func axChildren(_ element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
        guard err == .success, let rawArray = value as? [AnyObject] else {
            return []
        }
        var out: [AXUIElement] = []
        out.reserveCapacity(rawArray.count)
        for item in rawArray {
            if CFGetTypeID(item) == AXUIElementGetTypeID() {
                out.append(item as! AXUIElement)
            }
        }
        return out
    }

    private func axStringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard err == .success, let str = value as? String else {
            return nil
        }
        return str
    }

    private func axValueString(_ element: AXUIElement) -> String? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value)
        guard err == .success, let unwrapped = value else {
            return nil
        }
        if let s = unwrapped as? String {
            return s.count > 512 ? String(s.prefix(512)) : s
        }
        if let n = unwrapped as? NSNumber {
            return n.stringValue
        }
        return nil
    }

    private func axBoolAttribute(_ element: AXUIElement, _ attribute: String) -> Bool? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard err == .success, let unwrapped = value else {
            return nil
        }
        if let b = unwrapped as? Bool { return b }
        if let n = unwrapped as? NSNumber { return n.boolValue }
        return nil
    }

    private func axPointAttribute(_ element: AXUIElement, _ attribute: String) -> CGPoint? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard err == .success,
              let unwrapped = value,
              CFGetTypeID(unwrapped) == AXValueGetTypeID() else {
            return nil
        }
        let axVal = unwrapped as! AXValue
        var pt = CGPoint.zero
        guard AXValueGetValue(axVal, .cgPoint, &pt) else { return nil }
        return pt
    }

    private func axSizeAttribute(_ element: AXUIElement, _ attribute: String) -> CGSize? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard err == .success,
              let unwrapped = value,
              CFGetTypeID(unwrapped) == AXValueGetTypeID() else {
            return nil
        }
        let axVal = unwrapped as! AXValue
        var sz = CGSize.zero
        guard AXValueGetValue(axVal, .cgSize, &sz) else { return nil }
        return sz
    }

    private func axBoundsRelativeToWindow(_ element: AXUIElement, windowOrigin: Rect) -> Rect? {
        guard let pos = axPointAttribute(element, kAXPositionAttribute),
              let size = axSizeAttribute(element, kAXSizeAttribute),
              size.width >= 0,
              size.height >= 0 else {
            return nil
        }
        return Rect(
            x: Double(pos.x) - windowOrigin.x,
            y: Double(pos.y) - windowOrigin.y,
            width: Double(size.width),
            height: Double(size.height)
        )
    }

    private func firstNonEmpty(_ values: String?...) -> String? {
        for v in values {
            if let s = v?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
                return s
            }
        }
        return nil
    }

    private func normalizeAXRole(_ rawRole: String) -> String {
        switch rawRole {
        case "AXWindow": return "window"
        case "AXButton": return "button"
        case "AXTextField": return "text_field"
        case "AXSecureTextField": return "secure_text_field"
        case "AXTextArea": return "text_area"
        case "AXStaticText": return "static_text"
        case "AXCheckBox": return "checkbox"
        case "AXRadioButton": return "radio_button"
        case "AXPopUpButton": return "popup_button"
        case "AXComboBox": return "combo_box"
        case "AXLink": return "link"
        case "AXMenuItem": return "menu_item"
        case "AXMenuBarItem": return "menu_bar_item"
        case "AXTabGroup": return "tab_group"
        case "AXScrollArea": return "scroll_area"
        case "AXSlider": return "slider"
        case "AXGroup": return "group"
        case "AXToolbar": return "toolbar"
        case "AXTable": return "table"
        case "AXRow": return "row"
        case "AXCell": return "cell"
        case "AXImage": return "image"
        case "AXList": return "list"
        case "AXOutline": return "outline"
        case "AXWebArea": return "web_area"
        default:
            let stripped = rawRole.hasPrefix("AX") ? String(rawRole.dropFirst(2)) : rawRole
            return stripped.lowercased()
        }
    }

    private func isInteractiveAXRole(_ normalizedRole: String, element: AXUIElement) -> Bool {
        let interactiveRoles: Set<String> = [
            "button",
            "text_field",
            "secure_text_field",
            "text_area",
            "checkbox",
            "radio_button",
            "popup_button",
            "combo_box",
            "link",
            "menu_item",
            "menu_bar_item",
            "slider",
            "tab",
            "incrementor",
            "disclosuretriangle",
            "segmentedcontrol",
            "switch"
        ]
        if interactiveRoles.contains(normalizedRole) {
            return true
        }
        var namesRef: CFArray?
        if AXUIElementCopyActionNames(element, &namesRef) == .success,
           let names = namesRef as? [String] {
            return names.contains(kAXPressAction)
                || names.contains(kAXPickAction)
                || names.contains(kAXConfirmAction)
        }
        return false
    }

    private func nextSnapshotId() -> String {
        stateLock.lock()
        snapshotCounter += 1
        let num = snapshotCounter
        stateLock.unlock()
        let digits = String(num)
        let pad = String(repeating: "0", count: max(0, 4 - digits.count))
        return "snap_\(pad)\(digits)"
    }

    private func nextScreenshotId() -> String {
        stateLock.lock()
        screenshotCounter += 1
        let num = screenshotCounter
        stateLock.unlock()
        let digits = String(num)
        let pad = String(repeating: "0", count: max(0, 4 - digits.count))
        return "shot_\(pad)\(digits)"
    }

    // MARK: - macOS ANSI Virtual Key Map

    private static func virtualKeyCode(for key: String) -> CGKeyCode? {
        switch key {
        case "a": return 0x00
        case "s": return 0x01
        case "d": return 0x02
        case "f": return 0x03
        case "h": return 0x04
        case "g": return 0x05
        case "z": return 0x06
        case "x": return 0x07
        case "c": return 0x08
        case "v": return 0x09
        case "b": return 0x0B
        case "q": return 0x0C
        case "w": return 0x0D
        case "e": return 0x0E
        case "r": return 0x0F
        case "y": return 0x10
        case "t": return 0x11
        case "1": return 0x12
        case "2": return 0x13
        case "3": return 0x14
        case "4": return 0x15
        case "6": return 0x16
        case "5": return 0x17
        case "=", "equal": return 0x18
        case "9": return 0x19
        case "7": return 0x1A
        case "-", "minus": return 0x1B
        case "8": return 0x1C
        case "0": return 0x1D
        case "]": return 0x1E
        case "o": return 0x1F
        case "u": return 0x20
        case "[": return 0x21
        case "i": return 0x22
        case "p": return 0x23
        case "return", "enter": return 0x24
        case "l": return 0x25
        case "j": return 0x26
        case "'": return 0x27
        case "k": return 0x28
        case ";": return 0x29
        case "\\": return 0x2A
        case ",": return 0x2B
        case "/": return 0x2C
        case "n": return 0x2D
        case "m": return 0x2E
        case ".": return 0x2F
        case "tab": return 0x30
        case "space", " ": return 0x31
        case "`": return 0x32
        case "backspace": return 0x33
        case "escape", "esc": return 0x35
        case "delete", "forwarddelete": return 0x75
        case "home": return 0x73
        case "end": return 0x77
        case "pageup": return 0x74
        case "pagedown": return 0x79
        case "arrowleft", "left": return 0x7B
        case "arrowright", "right": return 0x7C
        case "arrowdown", "down": return 0x7D
        case "arrowup", "up": return 0x7E
        case "f1": return 0x7A
        case "f2": return 0x78
        case "f3": return 0x63
        case "f4": return 0x76
        case "f5": return 0x60
        case "f6": return 0x61
        case "f7": return 0x62
        case "f8": return 0x64
        case "f9": return 0x65
        case "f10": return 0x6D
        case "f11": return 0x67
        case "f12": return 0x6F
        default: return nil
        }
    }
}

/// Single-frame `SCStreamOutput` & `SCStreamDelegate` fallback for macOS 13.3–13.x.
private final class SingleFrameSCStreamOutput: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var finished = false
    private let windowId: String
    private let ciContext = CIContext()
    private let onComplete: (Result<CGImage, Error>) -> Void
    private var stream: SCStream?

    init(windowId: String, onComplete: @escaping (Result<CGImage, Error>) -> Void) {
        self.windowId = windowId
        self.onComplete = onComplete
    }

    func attach(stream: SCStream) {
        lock.lock()
        self.stream = stream
        lock.unlock()
    }

    func finish(_ result: Result<CGImage, Error>) {
        lock.lock()
        if finished {
            lock.unlock()
            return
        }
        finished = true
        let attachedStream = stream
        stream = nil
        lock.unlock()

        if let s = attachedStream {
            Task.detached {
                try? await s.stopCapture()
            }
        }
        onComplete(result)
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen else { return }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        guard let cgImage = ciContext.createCGImage(ciImage, from: ciImage.extent) else {
            return
        }
        finish(.success(cgImage))
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        finish(.failure(error))
    }
}
