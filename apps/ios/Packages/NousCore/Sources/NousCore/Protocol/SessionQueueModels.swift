import Foundation

// MARK: - Session Follow-Up Prompt Queue Models (Parity with /api/v1/sessions/:id/queue)

public enum QueuedTurnStatus: String, Codable, Sendable, Equatable {
    case queued
    case dispatched
    case cancelled
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = QueuedTurnStatus(rawValue: raw) ?? .unknown
    }
}

public struct QueuedTurnItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionId: String
    public let position: Int
    public let userPrompt: String
    public let artifacts: [ArtifactRef]
    public let cwd: String?
    public let status: QueuedTurnStatus
    public let createdAt: Int64
    public let updatedAt: Int64

    public init(
        id: String,
        sessionId: String,
        position: Int,
        userPrompt: String,
        artifacts: [ArtifactRef] = [],
        cwd: String? = nil,
        status: QueuedTurnStatus = .queued,
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.sessionId = sessionId
        self.position = position
        self.userPrompt = userPrompt
        self.artifacts = artifacts
        self.cwd = cwd
        self.status = status
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, sessionId, position, userPrompt, artifacts, cwd, status, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        position = try c.decodeIfPresent(Int.self, forKey: .position) ?? 0
        userPrompt = try c.decode(String.self, forKey: .userPrompt)
        artifacts = try c.decodeIfPresent([ArtifactRef].self, forKey: .artifacts) ?? []
        cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
        status = try c.decodeIfPresent(QueuedTurnStatus.self, forKey: .status) ?? .queued
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }
}

public struct SessionQueueState: Codable, Sendable, Equatable {
    public let sessionId: String
    public let paused: Bool
    public let pauseReason: String?
    public let items: [QueuedTurnItem]

    public init(
        sessionId: String,
        paused: Bool = false,
        pauseReason: String? = nil,
        items: [QueuedTurnItem] = []
    ) {
        self.sessionId = sessionId
        self.paused = paused
        self.pauseReason = pauseReason
        self.items = items
    }

    public static func empty(sessionId: String) -> SessionQueueState {
        SessionQueueState(sessionId: sessionId, paused: false, pauseReason: nil, items: [])
    }

    private enum CodingKeys: String, CodingKey {
        case sessionId, paused, pauseReason, items
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        paused = try c.decodeIfPresent(Bool.self, forKey: .paused) ?? false
        pauseReason = try c.decodeIfPresent(String.self, forKey: .pauseReason)
        items = try c.decodeIfPresent([QueuedTurnItem].self, forKey: .items) ?? []
    }
}

public struct SessionQueueResponse: Codable, Sendable, Equatable {
    public let queue: SessionQueueState

    public init(queue: SessionQueueState) {
        self.queue = queue
    }
}

public struct EnqueueSessionTurnResponse: Codable, Sendable, Equatable {
    public let item: QueuedTurnItem
    public let queue: SessionQueueState
    public let dispatched: Bool

    public init(item: QueuedTurnItem, queue: SessionQueueState, dispatched: Bool = false) {
        self.item = item
        self.queue = queue
        self.dispatched = dispatched
    }

    private enum CodingKeys: String, CodingKey {
        case item, queue, dispatched
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        item = try c.decode(QueuedTurnItem.self, forKey: .item)
        queue = try c.decode(SessionQueueState.self, forKey: .queue)
        dispatched = try c.decodeIfPresent(Bool.self, forKey: .dispatched) ?? false
    }
}

public struct RemoveQueuedTurnResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let removed: Bool
    public let queue: SessionQueueState

    public init(ok: Bool = true, removed: Bool = true, queue: SessionQueueState) {
        self.ok = ok
        self.removed = removed
        self.queue = queue
    }

    private enum CodingKeys: String, CodingKey {
        case ok, removed, queue
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        removed = try c.decodeIfPresent(Bool.self, forKey: .removed) ?? false
        queue = try c.decode(SessionQueueState.self, forKey: .queue)
    }
}

public struct ClearSessionQueueResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let clearedCount: Int
    public let queue: SessionQueueState

    public init(ok: Bool = true, clearedCount: Int = 0, queue: SessionQueueState) {
        self.ok = ok
        self.clearedCount = clearedCount
        self.queue = queue
    }

    private enum CodingKeys: String, CodingKey {
        case ok, clearedCount, queue
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        clearedCount = try c.decodeIfPresent(Int.self, forKey: .clearedCount) ?? 0
        queue = try c.decode(SessionQueueState.self, forKey: .queue)
    }
}

public struct PromoteQueuedTurnToSteerResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let delivered: Bool
    public let runId: String?
    public let steerId: String?
    public let mode: String?
    public let promotedItem: QueuedTurnItem?
    public let queue: SessionQueueState

    public init(
        ok: Bool,
        delivered: Bool,
        runId: String? = nil,
        steerId: String? = nil,
        mode: String? = nil,
        promotedItem: QueuedTurnItem? = nil,
        queue: SessionQueueState
    ) {
        self.ok = ok
        self.delivered = delivered
        self.runId = runId
        self.steerId = steerId
        self.mode = mode
        self.promotedItem = promotedItem
        self.queue = queue
    }

    private enum CodingKeys: String, CodingKey {
        case ok, delivered, runId, steerId, mode, promotedItem, queue
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        delivered = try c.decodeIfPresent(Bool.self, forKey: .delivered) ?? false
        runId = try c.decodeIfPresent(String.self, forKey: .runId)
        steerId = try c.decodeIfPresent(String.self, forKey: .steerId)
        mode = try c.decodeIfPresent(String.self, forKey: .mode)
        promotedItem = try c.decodeIfPresent(QueuedTurnItem.self, forKey: .promotedItem)
        queue = try c.decode(SessionQueueState.self, forKey: .queue)
    }
}

public struct ResumeSessionQueueResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let dispatched: Bool
    public let queue: SessionQueueState

    public init(ok: Bool = true, dispatched: Bool = false, queue: SessionQueueState) {
        self.ok = ok
        self.dispatched = dispatched
        self.queue = queue
    }

    private enum CodingKeys: String, CodingKey {
        case ok, dispatched, queue
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        dispatched = try c.decodeIfPresent(Bool.self, forKey: .dispatched) ?? false
        queue = try c.decode(SessionQueueState.self, forKey: .queue)
    }
}

// MARK: - Soft L2 Batch Approval Guard (Strictly Excludes Hard L2)

public enum ApprovalBatchTriageHelper {
    /// Returns ONLY routine Soft L2 approvals eligible for 1-tap batch approval.
    ///
    /// STRICT SECURITY INVARIANT: Hard L2 approvals (`isHardL2 == true`) and any approval
    /// flagged with `denyAllowSession == true` are ALWAYS excluded so they remain strictly
    /// individual Face-ID-gated confirmations.
    public static func eligibleRoutineApprovals(
        from approvals: [ApprovalRequest],
        nowMs: Int64? = nil
    ) -> [ApprovalRequest] {
        approvals.filter { approval in
            guard !approval.isHardL2, approval.denyAllowSession != true else {
                return false
            }
            if let nowMs, approval.expiresAtMs <= nowMs {
                return false
            }
            return true
        }
    }

    /// Batch approve CTA is shown only when at least 2 eligible routine Soft L2 approvals are pending.
    public static func canShowBatchApprove(
        approvals: [ApprovalRequest],
        nowMs: Int64? = nil
    ) -> Bool {
        eligibleRoutineApprovals(from: approvals, nowMs: nowMs).count >= 2
    }
}
