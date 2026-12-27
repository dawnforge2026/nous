import Foundation

/// Server-anchored elapsed turn stopwatch helper.
/// Anchoring to `activeTurnStartedAt` (epoch ms from Hub) guarantees switching tabs
/// or backgrounding the iOS app never resets the displayed elapsed time to `0s`.
public struct ActiveTurnTimer: Sendable, Equatable {
    public let startedAtMs: Int64

    public init(startedAtMs: Int64) {
        self.startedAtMs = startedAtMs
    }

    public func elapsedSeconds(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Int {
        max(0, Int((nowMs - startedAtMs) / 1000))
    }

    public func formattedElapsed(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        Self.format(seconds: elapsedSeconds(nowMs: nowMs))
    }

    public static func format(seconds totalSeconds: Int) -> String {
        let clamped = max(0, totalSeconds)
        if clamped < 60 {
            return "\(clamped)s"
        }
        let minutes = clamped / 60
        let secs = clamped % 60
        if minutes < 60 {
            return String(format: "%dm %02ds", minutes, secs)
        }
        let hours = minutes / 60
        let remMinutes = minutes % 60
        return String(format: "%dh %02dm", hours, remMinutes)
    }
}
