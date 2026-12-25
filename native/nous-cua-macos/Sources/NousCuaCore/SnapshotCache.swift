import Foundation

/// A single cached accessibility element binding `@uN` to its verified process/window/bounds identity
/// and optional live native handle (type-erased `AXUIElement` on macOS).
public struct CachedElementEntry {
    public let ref: String
    public let snapshotId: String
    public let windowId: String
    public let pid: Int32
    public let processStartTimeMs: Int64?
    public let node: A11yNode
    public let nativeHandle: AnyObject?

    public init(
        ref: String,
        snapshotId: String,
        windowId: String,
        pid: Int32,
        processStartTimeMs: Int64?,
        node: A11yNode,
        nativeHandle: AnyObject? = nil
    ) {
        self.ref = ref
        self.snapshotId = snapshotId
        self.windowId = windowId
        self.pid = pid
        self.processStartTimeMs = processStartTimeMs
        self.node = node
        self.nativeHandle = nativeHandle
    }
}

/// Stored snapshot record kept in bounded LRU memory for diffing, password rect lookup, and `@uN` lookup.
public struct CachedSnapshotRecord {
    public let snapshotId: String
    public let windowId: String
    public let pid: Int32
    public let processStartTimeMs: Int64?
    public let app: VerifiedAppIdentity
    public let bounds: Rect
    public let dpiScale: Double
    public let tree: [A11yNode]
    public let elementsByRef: [String: CachedElementEntry]
    public let passwordRects: [Rect]
    public let createdAt: Date

    public init(
        snapshotId: String,
        windowId: String,
        pid: Int32,
        processStartTimeMs: Int64?,
        app: VerifiedAppIdentity,
        bounds: Rect,
        dpiScale: Double,
        tree: [A11yNode],
        elementsByRef: [String: CachedElementEntry],
        passwordRects: [Rect],
        createdAt: Date = Date()
    ) {
        self.snapshotId = snapshotId
        self.windowId = windowId
        self.pid = pid
        self.processStartTimeMs = processStartTimeMs
        self.app = app
        self.bounds = bounds
        self.dpiScale = dpiScale
        self.tree = tree
        self.elementsByRef = elementsByRef
        self.passwordRects = passwordRects
        self.createdAt = createdAt
    }
}

/// Thread-safe bounded LRU cache for desktop CUA accessibility snapshots and screenshot coordinate spaces.
/// Defaults: max 8 windows, max 2,000 nodes/window, 5-minute TTL.
public final class SnapshotCache {
    public let maxWindows: Int
    public let maxNodesPerWindow: Int
    public let ttlSeconds: TimeInterval
    public let maxScreenshots: Int

    private let lock = NSLock()
    private var lruWindowOrder: [String] = []
    private var latestByWindow: [String: CachedSnapshotRecord] = [:]
    private var snapshotsById: [String: CachedSnapshotRecord] = [:]
    private var screenshotOrder: [String] = []
    private var screenshotsById: [String: ScreenshotCoordinateSpace] = [:]

    public init(
        maxWindows: Int = 8,
        maxNodesPerWindow: Int = 2000,
        ttlSeconds: TimeInterval = 300,
        maxScreenshots: Int = 16
    ) {
        self.maxWindows = max(1, maxWindows)
        self.maxNodesPerWindow = max(1, maxNodesPerWindow)
        self.ttlSeconds = max(1, ttlSeconds)
        self.maxScreenshots = max(1, maxScreenshots)
    }

    // MARK: - Deterministic Ref Assignment & Tree Truncation

    /// Assigns deterministic pre-order `@u<n>` refs and enforces the `maxNodes` cap.
    public static func assignDeterministicRefs(
        _ nodes: [A11yNode],
        startIndex: Int = 0,
        maxNodes: Int = 2000
    ) -> (nodes: [A11yNode], count: Int) {
        var counter = startIndex
        var emitted = 0
        let limit = max(1, maxNodes)

        func walk(_ list: [A11yNode]) -> [A11yNode] {
            var out: [A11yNode] = []
            for var node in list {
                if emitted >= limit { break }
                node.ref = "@u\(counter)"
                counter += 1
                emitted += 1
                if let children = node.children, !children.isEmpty, emitted < limit {
                    let mapped = walk(children)
                    node.children = mapped.isEmpty ? nil : mapped
                } else {
                    node.children = nil
                }
                out.append(node)
            }
            return out
        }

        let result = walk(nodes)
        return (result, emitted)
    }

    /// Flattens a tree into an ordered list of nodes (preserving pre-order).
    public static func flattenNodes(_ nodes: [A11yNode]) -> [A11yNode] {
        var flat: [A11yNode] = []
        func visit(_ list: [A11yNode]) {
            for node in list {
                flat.append(node)
                if let children = node.children {
                    visit(children)
                }
            }
        }
        visit(nodes)
        return flat
    }

    /// Computes a deterministic `TreeDiff` (`added`, `removedRefs`, `changed`) between two trees.
    public static func computeTreeDiff(
        baseSnapshotId: String,
        previous: [A11yNode],
        current: [A11yNode]
    ) -> TreeDiff {
        let prevFlat = flattenNodes(previous)
        let currFlat = flattenNodes(current)

        var prevByRef: [String: A11yNode] = [:]
        var prevOrder: [String] = []
        for node in prevFlat {
            prevByRef[node.ref] = node
            prevOrder.append(node.ref)
        }

        var currByRef: [String: A11yNode] = [:]
        var added: [A11yNode] = []
        var changed: [TreeDiffChange] = []

        for node in currFlat {
            currByRef[node.ref] = node
            guard let old = prevByRef[node.ref] else {
                var leafCopy = node
                leafCopy.children = nil
                added.append(leafCopy)
                continue
            }

            var fields: [String: AnyCodable] = [:]
            if old.role != node.role {
                fields["role"] = .string(node.role)
            }
            if old.name != node.name {
                fields["name"] = node.name.map(AnyCodable.string) ?? .null
            }
            if old.value != node.value {
                fields["value"] = node.value.map(AnyCodable.string) ?? .null
            }
            if old.description != node.description {
                fields["description"] = node.description.map(AnyCodable.string) ?? .null
            }
            if old.enabled != node.enabled {
                fields["enabled"] = node.enabled.map(AnyCodable.bool) ?? .null
            }
            if old.focused != node.focused {
                fields["focused"] = node.focused.map(AnyCodable.bool) ?? .null
            }
            if old.isPassword != node.isPassword {
                fields["isPassword"] = node.isPassword.map(AnyCodable.bool) ?? .null
            }
            if old.interactive != node.interactive {
                fields["interactive"] = node.interactive.map(AnyCodable.bool) ?? .null
            }
            if old.bounds != node.bounds {
                if let newBounds = node.bounds, let encoded = try? AnyCodable.fromEncodable(newBounds) {
                    fields["bounds"] = encoded
                } else {
                    fields["bounds"] = .null
                }
            }
            if !fields.isEmpty {
                changed.append(TreeDiffChange(ref: node.ref, fields: fields))
            }
        }

        var removedRefs: [String] = []
        for ref in prevOrder where currByRef[ref] == nil {
            removedRefs.append(ref)
        }

        return TreeDiff(
            baseSnapshotId: baseSnapshotId,
            added: added,
            removedRefs: removedRefs,
            changed: changed
        )
    }

    // MARK: - Staleness Verification

    /// Verifies that a cached `@uN` element still belongs to the exact same process, launch timestamp,
    /// window, accessibility role, and within 50% bounds drift; otherwise throws `STALE_ELEMENT_REF`.
    public static func validateElementFreshness(
        entry: CachedElementEntry,
        livePid: Int32,
        liveProcessStartTimeMs: Int64?,
        liveWindowId: String,
        liveRole: String?,
        liveBounds: Rect?
    ) throws {
        if livePid != entry.pid {
            throw staleError(
                windowId: liveWindowId,
                target: entry.ref,
                detail: "Target PID changed from \(entry.pid) to \(livePid)."
            )
        }
        if let expectedStart = entry.processStartTimeMs,
           let actualStart = liveProcessStartTimeMs,
           expectedStart != actualStart {
            throw staleError(
                windowId: liveWindowId,
                target: entry.ref,
                detail: "Process start timestamp changed (PID reused)."
            )
        }
        if liveWindowId != entry.windowId {
            throw staleError(
                windowId: liveWindowId,
                target: entry.ref,
                detail: "Element ref \(entry.ref) belongs to window \(entry.windowId), not \(liveWindowId)."
            )
        }
        if let actualRole = liveRole, actualRole != entry.node.role {
            throw staleError(
                windowId: liveWindowId,
                target: entry.ref,
                detail: "Element role changed from \(entry.node.role) to \(actualRole)."
            )
        }
        if let orig = entry.node.bounds, let live = liveBounds {
            let refWidth = max(orig.width, 1.0)
            let refHeight = max(orig.height, 1.0)
            let origCenterX = orig.x + orig.width / 2.0
            let origCenterY = orig.y + orig.height / 2.0
            let liveCenterX = live.x + live.width / 2.0
            let liveCenterY = live.y + live.height / 2.0
            let dx = abs(liveCenterX - origCenterX)
            let dy = abs(liveCenterY - origCenterY)
            let dw = abs(live.width - orig.width)
            let dh = abs(live.height - orig.height)
            if dx > refWidth * 0.5 || dy > refHeight * 0.5 || dw > refWidth * 0.5 || dh > refHeight * 0.5 {
                throw staleError(
                    windowId: liveWindowId,
                    target: entry.ref,
                    detail: "Element bounds drifted more than 50% since snapshot \(entry.snapshotId)."
                )
            }
        }
    }

    private static func staleError(windowId: String, target: String, detail: String) -> DesktopCuaFailure {
        DesktopCuaFailure(
            code: .staleElementRef,
            message: "Element reference \(target) is stale or no longer matches verified bounds/role.",
            retryable: true,
            detail: detail,
            windowId: windowId,
            target: target
        )
    }

    // MARK: - Snapshot Storage & Lookup

    @discardableResult
    public func storeSnapshot(
        snapshotId: String,
        windowId: String,
        pid: Int32,
        processStartTimeMs: Int64?,
        app: VerifiedAppIdentity,
        bounds: Rect,
        dpiScale: Double,
        tree: [A11yNode],
        nativeHandles: [String: AnyObject] = [:],
        passwordRects: [Rect] = [],
        now: Date = Date()
    ) -> CachedSnapshotRecord {
        lock.lock()
        defer { lock.unlock() }

        pruneExpiredLocked(now: now)

        // Enforce maxNodesPerWindow cap by truncating excess nodes.
        let boundedTree = truncateTree(tree, maxNodes: maxNodesPerWindow)
        let flat = SnapshotCache.flattenNodes(boundedTree)

        var entries: [String: CachedElementEntry] = [:]
        entries.reserveCapacity(flat.count)
        for node in flat {
            entries[node.ref] = CachedElementEntry(
                ref: node.ref,
                snapshotId: snapshotId,
                windowId: windowId,
                pid: pid,
                processStartTimeMs: processStartTimeMs,
                node: node,
                nativeHandle: nativeHandles[node.ref]
            )
        }

        let record = CachedSnapshotRecord(
            snapshotId: snapshotId,
            windowId: windowId,
            pid: pid,
            processStartTimeMs: processStartTimeMs,
            app: app,
            bounds: bounds,
            dpiScale: dpiScale,
            tree: boundedTree,
            elementsByRef: entries,
            passwordRects: passwordRects,
            createdAt: now
        )

        if let previousForWindow = latestByWindow[windowId], previousForWindow.snapshotId != snapshotId {
            // Keep only the immediately previous snapshot per window alongside the newest for delta diffs,
            // evicting any older generations for this window.
            let staleIds = snapshotsById.values
                .filter { $0.windowId == windowId && $0.snapshotId != previousForWindow.snapshotId }
                .map { $0.snapshotId }
            for sid in staleIds {
                snapshotsById.removeValue(forKey: sid)
            }
        }

        latestByWindow[windowId] = record
        snapshotsById[snapshotId] = record
        touchWindowLruLocked(windowId)
        evictOverflowWindowsLocked()

        return record
    }

    public func latestSnapshot(forWindow windowId: String, now: Date = Date()) -> CachedSnapshotRecord? {
        lock.lock()
        defer { lock.unlock() }
        pruneExpiredLocked(now: now)
        guard let record = latestByWindow[windowId] else { return nil }
        touchWindowLruLocked(windowId)
        return record
    }

    public func snapshot(byId snapshotId: String, now: Date = Date()) -> CachedSnapshotRecord? {
        lock.lock()
        defer { lock.unlock() }
        pruneExpiredLocked(now: now)
        guard let record = snapshotsById[snapshotId] else { return nil }
        touchWindowLruLocked(record.windowId)
        return record
    }

    public func lookupElement(
        windowId: String,
        ref: String,
        snapshotId: String? = nil,
        now: Date = Date()
    ) -> CachedElementEntry? {
        lock.lock()
        defer { lock.unlock() }
        pruneExpiredLocked(now: now)

        let record: CachedSnapshotRecord?
        if let sid = snapshotId {
            record = snapshotsById[sid]
        } else {
            record = latestByWindow[windowId]
        }
        guard let found = record, found.windowId == windowId else {
            return nil
        }
        touchWindowLruLocked(windowId)
        return found.elementsByRef[ref]
    }

    public var cachedWindowCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return latestByWindow.count
    }

    // MARK: - Screenshot Coordinate Space Storage

    public func storeScreenshotSpace(_ space: ScreenshotCoordinateSpace, now: Date = Date()) {
        lock.lock()
        defer { lock.unlock() }
        pruneExpiredLocked(now: now)
        screenshotsById[space.screenshotId] = space
        screenshotOrder.removeAll { $0 == space.screenshotId }
        screenshotOrder.append(space.screenshotId)
        while screenshotOrder.count > maxScreenshots {
            let evicted = screenshotOrder.removeFirst()
            screenshotsById.removeValue(forKey: evicted)
        }
    }

    public func screenshotSpace(byId screenshotId: String, now: Date = Date()) -> ScreenshotCoordinateSpace? {
        lock.lock()
        defer { lock.unlock() }
        pruneExpiredLocked(now: now)
        guard let space = screenshotsById[screenshotId] else { return nil }
        screenshotOrder.removeAll { $0 == screenshotId }
        screenshotOrder.append(screenshotId)
        return space
    }

    public func clear() {
        lock.lock()
        defer { lock.unlock() }
        lruWindowOrder.removeAll()
        latestByWindow.removeAll()
        snapshotsById.removeAll()
        screenshotOrder.removeAll()
        screenshotsById.removeAll()
    }

    // MARK: - Internal Helpers

    private func touchWindowLruLocked(_ windowId: String) {
        lruWindowOrder.removeAll { $0 == windowId }
        lruWindowOrder.append(windowId)
    }

    private func evictOverflowWindowsLocked() {
        while lruWindowOrder.count > maxWindows {
            let evictedWindow = lruWindowOrder.removeFirst()
            latestByWindow.removeValue(forKey: evictedWindow)
            let ids = snapshotsById.values.filter { $0.windowId == evictedWindow }.map { $0.snapshotId }
            for sid in ids {
                snapshotsById.removeValue(forKey: sid)
            }
        }
    }

    private func pruneExpiredLocked(now: Date) {
        let expiredSnapshotIds = snapshotsById.values
            .filter { now.timeIntervalSince($0.createdAt) > ttlSeconds }
            .map { $0.snapshotId }
        for sid in expiredSnapshotIds {
            snapshotsById.removeValue(forKey: sid)
        }

        let expiredWindows = latestByWindow.values
            .filter { now.timeIntervalSince($0.createdAt) > ttlSeconds }
            .map { $0.windowId }
        for wid in expiredWindows {
            latestByWindow.removeValue(forKey: wid)
            lruWindowOrder.removeAll { $0 == wid }
        }

        let expiredShots = screenshotsById.values
            .filter { now.timeIntervalSince($0.createdAt) > ttlSeconds }
            .map { $0.screenshotId }
        for shotId in expiredShots {
            screenshotsById.removeValue(forKey: shotId)
            screenshotOrder.removeAll { $0 == shotId }
        }
    }

    private func truncateTree(_ nodes: [A11yNode], maxNodes: Int) -> [A11yNode] {
        var remaining = max(1, maxNodes)
        func trim(_ list: [A11yNode]) -> [A11yNode] {
            var out: [A11yNode] = []
            for var node in list {
                if remaining <= 0 { break }
                remaining -= 1
                if let children = node.children, !children.isEmpty, remaining > 0 {
                    let trimmedChildren = trim(children)
                    node.children = trimmedChildren.isEmpty ? nil : trimmedChildren
                } else {
                    node.children = nil
                }
                out.append(node)
            }
            return out
        }
        return trim(nodes)
    }
}
