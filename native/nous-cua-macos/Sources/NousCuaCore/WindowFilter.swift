import Foundation

/// Accessibility hint describing the frontmost application's `AXFocusedWindow`
/// so window enumeration can prefer the genuinely focused window over other
/// onscreen windows owned by the same process.
public struct FocusedAXWindowHint: Equatable, Sendable {
    public let title: String?
    public let bounds: Rect?

    public init(title: String? = nil, bounds: Rect? = nil) {
        self.title = title
        self.bounds = bounds
    }
}

/// Pure representation of a raw `CGWindowListCopyWindowInfo` entry used for
/// deterministic filtering and unit testing outside AppKit/WindowServer.
public struct WindowFilterCandidate: Equatable, Sendable {
    public let windowId: String
    public let layer: Int
    public let alpha: Double
    public let ownerPid: Int32
    public let bounds: Rect
    public let rawTitle: String
    public let ownerName: String?
    public let bundleId: String?
    public let executablePath: String?
    public let isProhibitedActivationPolicy: Bool
    public let isRegularActivationPolicy: Bool
    public let isOnScreen: Bool
    public let isAppHidden: Bool
    public let isMinimizedViaAX: Bool

    public init(
        windowId: String,
        layer: Int = 0,
        alpha: Double = 1.0,
        ownerPid: Int32,
        bounds: Rect,
        rawTitle: String = "",
        ownerName: String? = nil,
        bundleId: String? = nil,
        executablePath: String? = nil,
        isProhibitedActivationPolicy: Bool = false,
        isRegularActivationPolicy: Bool = true,
        isOnScreen: Bool = true,
        isAppHidden: Bool = false,
        isMinimizedViaAX: Bool = false
    ) {
        self.windowId = windowId
        self.layer = layer
        self.alpha = alpha
        self.ownerPid = ownerPid
        self.bounds = bounds
        self.rawTitle = rawTitle
        self.ownerName = ownerName
        self.bundleId = bundleId
        self.executablePath = executablePath
        self.isProhibitedActivationPolicy = isProhibitedActivationPolicy
        self.isRegularActivationPolicy = isRegularActivationPolicy
        self.isOnScreen = isOnScreen
        self.isAppHidden = isAppHidden
        self.isMinimizedViaAX = isMinimizedViaAX
    }
}

/// Projection of an accepted window used to determine which single window
/// (if any) receives `focused = true`.
public struct FocusedWindowCandidate: Equatable, Sendable {
    public let windowId: String
    public let pid: Int32
    public let rawTitle: String
    public let title: String
    public let bounds: Rect
    public let isOnScreen: Bool
    public let minimized: Bool

    public init(
        windowId: String,
        pid: Int32,
        rawTitle: String,
        title: String,
        bounds: Rect,
        isOnScreen: Bool,
        minimized: Bool
    ) {
        self.windowId = windowId
        self.pid = pid
        self.rawTitle = rawTitle
        self.title = title
        self.bounds = bounds
        self.isOnScreen = isOnScreen
        self.minimized = minimized
    }
}

public enum WindowFilterDecision: Equatable, Sendable {
    case drop
    case keep(minimized: Bool)
}

public struct FilteredWindowResult: Equatable, Sendable {
    public let windowId: String
    public let minimized: Bool
    public let focused: Bool

    public init(windowId: String, minimized: Bool, focused: Bool) {
        self.windowId = windowId
        self.minimized = minimized
        self.focused = focused
    }
}

/// Pure macOS window-enumeration filter and focus resolver.
///
/// Filters out:
/// 1. Non-standard layers (`layer != 0`) and zero-alpha (`alpha <= 0`) windows.
/// 2. System chrome (`Dock`, `WindowManager`, `ControlCenter`, `NotificationCenterUI`, `Spotlight`).
/// 3. Non-UI / XPC helper processes (`activationPolicy == .prohibited`, `.xpc.` bundle IDs,
///    `.xpc/` executables, `CursorUIViewService`, `OpenAndSavePanelService`, `AutoFill`).
/// 4. Offscreen WindowServer menu-bar strips (`y == 0 && height <= 44 && rawTitle.isEmpty && !isOnScreen`).
/// 5. Degenerate or non-regular offscreen windows, while retaining real windows of `.regular` GUI apps
///    residing on other macOS Desktop / Fullscreen Spaces (not phantom menu-bar strips, with either
///    real window dimensions `>= 100x80` or a non-empty `rawTitle`) as well as genuinely hidden/minimized windows.
/// 6. Phantom offscreen `500×500` AppKit/WindowServer backing shell windows when the same `ownerPid`
///    already has at least one other retained window.
///
/// Assigns `focused = true` strictly to a single onscreen, non-minimized, non-phantom window
/// owned by `frontmostPid` (preferring the window matching `AXFocusedWindow` when available).
public enum WindowFilter {
    public static let maxMenuBarStripHeight: Double = 44.0
    public static let minOtherSpaceWindowWidth: Double = 100.0
    public static let minOtherSpaceWindowHeight: Double = 80.0
    public static let appKitBackingShellSize: Double = 500.0
    public static let appKitBackingShellTolerance: Double = 1.0

    public static let systemChromeBundleIds: Set<String> = [
        "com.apple.dock",
        "com.apple.windowmanager",
        "com.apple.controlcenter",
        "com.apple.notificationcenterui",
        "com.apple.spotlight"
    ]

    private static let nonUiBundlePrefixes: [String] = [
        "com.apple.viewbridge.",
        "com.apple.textinputui.",
        "com.apple.autofill",
        "com.apple.cursoruiviewservice",
        "com.apple.openandsavepanelservice"
    ]

    private static let nonUiHelperTokens: [String] = [
        "cursoruiviewservice",
        "openandsavepanelservice",
        "autofillpanelservice",
        "viewbridgeauxiliary"
    ]

    public static func isSystemChrome(bundleId: String?) -> Bool {
        guard let raw = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !raw.isEmpty else {
            return false
        }
        return systemChromeBundleIds.contains(raw)
    }

    public static func isNonUiOrXpcHelper(
        bundleId: String?,
        executablePath: String?,
        ownerName: String?,
        isProhibitedActivationPolicy: Bool
    ) -> Bool {
        if isProhibitedActivationPolicy {
            return true
        }

        let bid = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let exe = executablePath?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let owner = ownerName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""

        if bid.contains(".xpc.") || bid.hasSuffix(".xpc") || exe.contains(".xpc/") {
            return true
        }

        if !bid.isEmpty && nonUiBundlePrefixes.contains(where: { bid.hasPrefix($0) }) {
            return true
        }

        for token in nonUiHelperTokens {
            if bid.contains(token) || owner == token || exe.contains(token) {
                return true
            }
        }

        if owner == "autofill" && (bid.isEmpty || bid.hasPrefix("com.apple.") || exe.hasPrefix("/system/")) {
            return true
        }

        return false
    }

    public static func isPhantomMenuBarStrip(
        bounds: Rect,
        rawTitle: String,
        isOnScreen: Bool
    ) -> Bool {
        guard !isOnScreen else { return false }
        guard abs(bounds.y) <= 0.5 && bounds.height <= maxMenuBarStripHeight else {
            return false
        }
        return rawTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Returns `true` when an offscreen non-hidden, non-minimized window matches macOS's
    /// phantom `500×500` AppKit/WindowServer backing shell heuristic (exact `500×500 ± 1pt`
    /// with an empty title or a title case-insensitively matching `ownerName`).
    public static func isOffscreenAppKitBackingShellCandidate(
        bounds: Rect,
        rawTitle: String,
        ownerName: String?,
        isOnScreen: Bool,
        isAppHidden: Bool,
        isMinimizedViaAX: Bool
    ) -> Bool {
        guard !isOnScreen && !isAppHidden && !isMinimizedViaAX else {
            return false
        }
        guard bounds.width.isFinite && bounds.height.isFinite,
              abs(bounds.width - appKitBackingShellSize) <= appKitBackingShellTolerance,
              abs(bounds.height - appKitBackingShellSize) <= appKitBackingShellTolerance else {
            return false
        }
        let trimmedTitle = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedTitle.isEmpty {
            return true
        }
        if let owner = ownerName?.trimmingCharacters(in: .whitespacesAndNewlines), !owner.isEmpty {
            return trimmedTitle.caseInsensitiveCompare(owner) == .orderedSame
        }
        return false
    }

    /// Post-filters retained windows to drop phantom offscreen `500×500` AppKit backing shell
    /// windows ONLY when the same `ownerPid` has at least one other retained window in the list.
    public static func filterOffscreenAppKitBackingShells<T>(
        _ items: [T],
        ownerPid: (T) -> Int32,
        bounds: (T) -> Rect,
        rawTitle: (T) -> String,
        ownerName: (T) -> String?,
        isOnScreen: (T) -> Bool,
        isAppHidden: (T) -> Bool,
        isMinimizedViaAX: (T) -> Bool
    ) -> [T] {
        var remainingByPid: [Int32: Int] = [:]
        for item in items {
            remainingByPid[ownerPid(item), default: 0] += 1
        }

        var filtered: [T] = []
        filtered.reserveCapacity(items.count)
        for item in items {
            let pid = ownerPid(item)
            let isShell = isOffscreenAppKitBackingShellCandidate(
                bounds: bounds(item),
                rawTitle: rawTitle(item),
                ownerName: ownerName(item),
                isOnScreen: isOnScreen(item),
                isAppHidden: isAppHidden(item),
                isMinimizedViaAX: isMinimizedViaAX(item)
            )
            if isShell, (remainingByPid[pid] ?? 0) > 1 {
                remainingByPid[pid] = (remainingByPid[pid] ?? 1) - 1
                continue
            }
            filtered.append(item)
        }
        return filtered
    }

    public static func evaluateCandidate(
        layer: Int,
        alpha: Double,
        ownerPid: Int32,
        selfPid: Int32,
        bounds: Rect,
        rawTitle: String,
        ownerName: String?,
        bundleId: String?,
        executablePath: String?,
        isProhibitedActivationPolicy: Bool,
        isRegularActivationPolicy: Bool = true,
        isOnScreen: Bool,
        isAppHidden: Bool,
        isMinimizedViaAX: () -> Bool
    ) -> WindowFilterDecision {
        guard layer == 0 else {
            return .drop
        }
        guard alpha.isFinite && alpha > 0.0 else {
            return .drop
        }
        guard ownerPid > 0 && ownerPid != selfPid else {
            return .drop
        }
        guard bounds.width.isFinite && bounds.height.isFinite && bounds.width >= 2 && bounds.height >= 2 else {
            return .drop
        }
        if isSystemChrome(bundleId: bundleId) {
            return .drop
        }
        if isNonUiOrXpcHelper(
            bundleId: bundleId,
            executablePath: executablePath,
            ownerName: ownerName,
            isProhibitedActivationPolicy: isProhibitedActivationPolicy
        ) {
            return .drop
        }
        if isPhantomMenuBarStrip(bounds: bounds, rawTitle: rawTitle, isOnScreen: isOnScreen) {
            return .drop
        }

        if !isOnScreen {
            if isAppHidden || isMinimizedViaAX() {
                return .keep(minimized: true)
            }
            let hasTitle = !rawTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let hasRealDimensions = bounds.width >= minOtherSpaceWindowWidth
                && bounds.height >= minOtherSpaceWindowHeight
            if isRegularActivationPolicy && (hasTitle || hasRealDimensions) {
                return .keep(minimized: false)
            }
            return .drop
        }

        return .keep(minimized: false)
    }

    public static func selectFocusedWindowId(
        candidates: [FocusedWindowCandidate],
        frontmostPid: Int32,
        focusedAXHint: FocusedAXWindowHint?
    ) -> String? {
        guard frontmostPid > 0 else { return nil }
        let eligible = candidates.filter { $0.pid == frontmostPid && $0.isOnScreen && !$0.minimized }
        guard !eligible.isEmpty else { return nil }

        if let hint = focusedAXHint {
            let hintTitle = hint.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

            if let hintBounds = hint.bounds {
                var bestWindowId: String?
                var bestScore = Double.infinity
                for candidate in eligible {
                    let dist = abs(candidate.bounds.x - hintBounds.x)
                        + abs(candidate.bounds.y - hintBounds.y)
                        + abs(candidate.bounds.width - hintBounds.width)
                        + abs(candidate.bounds.height - hintBounds.height)
                    guard dist <= 64.0 else { continue }
                    var score = dist
                    if !hintTitle.isEmpty && (candidate.rawTitle == hintTitle || candidate.title == hintTitle) {
                        score -= 4.0
                    }
                    if score < bestScore {
                        bestScore = score
                        bestWindowId = candidate.windowId
                    }
                }
                if let matched = bestWindowId {
                    return matched
                }
            }

            if !hintTitle.isEmpty {
                if let titleMatch = eligible.first(where: { $0.rawTitle == hintTitle || $0.title == hintTitle }) {
                    return titleMatch.windowId
                }
            }
        }

        return eligible[0].windowId
    }

    public static func filterAndResolveFocus(
        candidates: [WindowFilterCandidate],
        selfPid: Int32,
        frontmostPid: Int32,
        focusedAXHint: FocusedAXWindowHint? = nil
    ) -> [FilteredWindowResult] {
        struct RetainedItem {
            let candidate: WindowFilterCandidate
            let focused: FocusedWindowCandidate
        }

        var retained: [RetainedItem] = []
        retained.reserveCapacity(candidates.count)

        for candidate in candidates {
            let decision = evaluateCandidate(
                layer: candidate.layer,
                alpha: candidate.alpha,
                ownerPid: candidate.ownerPid,
                selfPid: selfPid,
                bounds: candidate.bounds,
                rawTitle: candidate.rawTitle,
                ownerName: candidate.ownerName,
                bundleId: candidate.bundleId,
                executablePath: candidate.executablePath,
                isProhibitedActivationPolicy: candidate.isProhibitedActivationPolicy,
                isRegularActivationPolicy: candidate.isRegularActivationPolicy,
                isOnScreen: candidate.isOnScreen,
                isAppHidden: candidate.isAppHidden,
                isMinimizedViaAX: { candidate.isMinimizedViaAX }
            )
            guard case .keep(let minimized) = decision else {
                continue
            }
            let displayTitle = candidate.rawTitle.isEmpty
                ? (candidate.ownerName ?? candidate.bundleId ?? candidate.windowId)
                : candidate.rawTitle
            retained.append(
                RetainedItem(
                    candidate: candidate,
                    focused: FocusedWindowCandidate(
                        windowId: candidate.windowId,
                        pid: candidate.ownerPid,
                        rawTitle: candidate.rawTitle,
                        title: displayTitle,
                        bounds: candidate.bounds,
                        isOnScreen: candidate.isOnScreen,
                        minimized: minimized
                    )
                )
            )
        }

        let kept = filterOffscreenAppKitBackingShells(
            retained,
            ownerPid: { $0.candidate.ownerPid },
            bounds: { $0.candidate.bounds },
            rawTitle: { $0.candidate.rawTitle },
            ownerName: { $0.candidate.ownerName },
            isOnScreen: { $0.candidate.isOnScreen },
            isAppHidden: { $0.candidate.isAppHidden },
            isMinimizedViaAX: { $0.candidate.isMinimizedViaAX }
        ).map { $0.focused }

        let focusedId = selectFocusedWindowId(
            candidates: kept,
            frontmostPid: frontmostPid,
            focusedAXHint: focusedAXHint
        )

        return kept.map { item in
            FilteredWindowResult(
                windowId: item.windowId,
                minimized: item.minimized,
                focused: item.windowId == focusedId
            )
        }
    }
}
