import Foundation

// MARK: - Multi-Lane Race (Arena) Protocol Models

public enum SessionRaceIsolationMode: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case autoIsolated
    case cowClone
    case newWorktree
    case sharedReadonly
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "auto_isolated": self = .autoIsolated
        case "cow_clone": self = .cowClone
        case "new_worktree": self = .newWorktree
        case "shared_readonly": self = .sharedReadonly
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .autoIsolated: return "auto_isolated"
        case .cowClone: return "cow_clone"
        case .newWorktree: return "new_worktree"
        case .sharedReadonly: return "shared_readonly"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "auto_isolated"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum SessionRaceStatus: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case running
    case completed
    case decided
    case archived
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "running": self = .running
        case "completed": self = .completed
        case "decided": self = .decided
        case "archived": self = .archived
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .running: return "running"
        case .completed: return "completed"
        case .decided: return "decided"
        case .archived: return "archived"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "running"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum SessionRaceLaneStatus: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case active
    case eliminated
    case winner
    case failed
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "active": self = .active
        case "eliminated": self = .eliminated
        case "winner": self = .winner
        case "failed": self = .failed
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .active: return "active"
        case .eliminated: return "eliminated"
        case .winner: return "winner"
        case .failed: return "failed"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "active"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public struct SessionRaceLaneRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String { laneId }

    public let raceId: String
    public let laneId: String
    public let laneIndex: Int
    public let label: String
    public let blindAlias: String
    public let botId: String
    public let botName: String?
    public let nodeId: String
    public let sessionId: String
    public let provider: String
    public let model: String
    public let effort: String
    public let worktreeId: String?
    public let worktreePath: String?
    public let branchName: String?
    public let status: SessionRaceLaneStatus
    public let eliminatedAt: Int64?
    public let eliminatedReason: String?
    public let createdAt: Int64

    // Enriched live / derived telemetry
    public let sessionStatus: String?
    public let derivedState: String?
    public let turnCount: Int?
    public let stepCount: Int?
    public let elapsedMs: Int64?
    public let totalInputTokens: Int?
    public let totalCachedTokens: Int?
    public let totalOutputTokens: Int?
    public let weightedCostUnits: Int?
    public let pendingApprovalsCount: Int?
    public let errorCount: Int?
    public let filesChanged: Int?
    public let additions: Int?
    public let deletions: Int?
    public let latestStepPreview: String?
    public let finalResponsePreview: String?
    public let lastMessagePreview: String?

    public init(
        raceId: String = "",
        laneId: String,
        laneIndex: Int = 0,
        label: String,
        blindAlias: String? = nil,
        botId: String,
        botName: String? = nil,
        nodeId: String = "",
        sessionId: String,
        provider: String = "",
        model: String = "",
        effort: String = "default",
        worktreeId: String? = nil,
        worktreePath: String? = nil,
        branchName: String? = nil,
        status: SessionRaceLaneStatus = .active,
        eliminatedAt: Int64? = nil,
        eliminatedReason: String? = nil,
        createdAt: Int64 = 0,
        sessionStatus: String? = nil,
        derivedState: String? = nil,
        turnCount: Int? = nil,
        stepCount: Int? = nil,
        elapsedMs: Int64? = nil,
        totalInputTokens: Int? = nil,
        totalCachedTokens: Int? = nil,
        totalOutputTokens: Int? = nil,
        weightedCostUnits: Int? = nil,
        pendingApprovalsCount: Int? = nil,
        errorCount: Int? = nil,
        filesChanged: Int? = nil,
        additions: Int? = nil,
        deletions: Int? = nil,
        latestStepPreview: String? = nil,
        finalResponsePreview: String? = nil,
        lastMessagePreview: String? = nil
    ) {
        self.raceId = raceId
        self.laneId = laneId
        self.laneIndex = laneIndex
        self.label = label
        self.blindAlias = blindAlias ?? Self.defaultBlindAlias(for: laneIndex)
        self.botId = botId
        self.botName = botName
        self.nodeId = nodeId
        self.sessionId = sessionId
        self.provider = provider
        self.model = model
        self.effort = effort
        self.worktreeId = worktreeId
        self.worktreePath = worktreePath
        self.branchName = branchName
        self.status = status
        self.eliminatedAt = eliminatedAt
        self.eliminatedReason = eliminatedReason
        self.createdAt = createdAt
        self.sessionStatus = sessionStatus
        self.derivedState = derivedState
        self.turnCount = turnCount
        self.stepCount = stepCount
        self.elapsedMs = elapsedMs
        self.totalInputTokens = totalInputTokens
        self.totalCachedTokens = totalCachedTokens
        self.totalOutputTokens = totalOutputTokens
        self.weightedCostUnits = weightedCostUnits
        self.pendingApprovalsCount = pendingApprovalsCount
        self.errorCount = errorCount
        self.filesChanged = filesChanged
        self.additions = additions
        self.deletions = deletions
        self.latestStepPreview = latestStepPreview
        self.finalResponsePreview = finalResponsePreview
        self.lastMessagePreview = lastMessagePreview
    }

    private enum CodingKeys: String, CodingKey {
        case raceId, laneId, laneIndex, label, blindAlias, botId, botName, nodeId, sessionId
        case provider, model, effort, worktreeId, worktreePath, branchName, status
        case eliminatedAt, eliminatedReason, createdAt
        case sessionStatus, derivedState, turnCount, stepCount, elapsedMs
        case totalInputTokens, totalCachedTokens, totalOutputTokens, weightedCostUnits
        case pendingApprovalsCount, errorCount, filesChanged, additions, deletions
        case latestStepPreview, finalResponsePreview, lastMessagePreview
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let idx = (try? c.decode(Int.self, forKey: .laneIndex)) ?? 0
        self.raceId = (try? c.decode(String.self, forKey: .raceId)) ?? ""
        self.laneId = try c.decode(String.self, forKey: .laneId)
        self.laneIndex = idx
        self.label = (try? c.decode(String.self, forKey: .label)) ?? Self.defaultBlindAlias(for: idx)
        let rawAlias = (try? c.decode(String.self, forKey: .blindAlias))?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.blindAlias = (rawAlias?.isEmpty == false ? rawAlias! : Self.defaultBlindAlias(for: idx))
        self.botId = (try? c.decode(String.self, forKey: .botId)) ?? ""
        self.botName = try? c.decodeIfPresent(String.self, forKey: .botName)
        self.nodeId = (try? c.decode(String.self, forKey: .nodeId)) ?? ""
        self.sessionId = (try? c.decode(String.self, forKey: .sessionId)) ?? ""
        self.provider = (try? c.decode(String.self, forKey: .provider)) ?? ""
        self.model = (try? c.decode(String.self, forKey: .model)) ?? ""
        self.effort = (try? c.decode(String.self, forKey: .effort)) ?? "default"
        self.worktreeId = try? c.decodeIfPresent(String.self, forKey: .worktreeId)
        self.worktreePath = try? c.decodeIfPresent(String.self, forKey: .worktreePath)
        self.branchName = try? c.decodeIfPresent(String.self, forKey: .branchName)
        self.status = (try? c.decode(SessionRaceLaneStatus.self, forKey: .status)) ?? .active
        self.eliminatedAt = try? c.decodeIfPresent(Int64.self, forKey: .eliminatedAt)
        self.eliminatedReason = try? c.decodeIfPresent(String.self, forKey: .eliminatedReason)
        self.createdAt = (try? c.decode(Int64.self, forKey: .createdAt)) ?? 0

        self.sessionStatus = try? c.decodeIfPresent(String.self, forKey: .sessionStatus)
        self.derivedState = try? c.decodeIfPresent(String.self, forKey: .derivedState)
        self.turnCount = try? c.decodeIfPresent(Int.self, forKey: .turnCount)
        self.stepCount = try? c.decodeIfPresent(Int.self, forKey: .stepCount)
        self.elapsedMs = try? c.decodeIfPresent(Int64.self, forKey: .elapsedMs)
        self.totalInputTokens = try? c.decodeIfPresent(Int.self, forKey: .totalInputTokens)
        self.totalCachedTokens = try? c.decodeIfPresent(Int.self, forKey: .totalCachedTokens)
        self.totalOutputTokens = try? c.decodeIfPresent(Int.self, forKey: .totalOutputTokens)
        self.weightedCostUnits = try? c.decodeIfPresent(Int.self, forKey: .weightedCostUnits)
        self.pendingApprovalsCount = try? c.decodeIfPresent(Int.self, forKey: .pendingApprovalsCount)
        self.errorCount = try? c.decodeIfPresent(Int.self, forKey: .errorCount)
        self.filesChanged = try? c.decodeIfPresent(Int.self, forKey: .filesChanged)
        self.additions = try? c.decodeIfPresent(Int.self, forKey: .additions)
        self.deletions = try? c.decodeIfPresent(Int.self, forKey: .deletions)
        self.latestStepPreview = try? c.decodeIfPresent(String.self, forKey: .latestStepPreview)
        self.finalResponsePreview = try? c.decodeIfPresent(String.self, forKey: .finalResponsePreview)
        self.lastMessagePreview = try? c.decodeIfPresent(String.self, forKey: .lastMessagePreview)
    }

    public static func defaultBlindAlias(for index: Int) -> String {
        let clamped = max(0, index)
        if clamped < 26, let scalar = UnicodeScalar(65 + clamped) {
            return "Lane \(Character(scalar))"
        }
        return "Lane \(clamped + 1)"
    }

    public var totalTokens: Int {
        (totalInputTokens ?? 0) + (totalOutputTokens ?? 0)
    }

    public var isLaneSessionRunning: Bool {
        let s = (sessionStatus ?? derivedState ?? "").lowercased()
        return s == "running" || s == "checkpointing" || s == "awaiting_approval"
    }

    public var bestOutputPreview: String? {
        for candidate in [finalResponsePreview, lastMessagePreview, latestStepPreview] {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
        }
        return nil
    }

    public var formattedElapsedDuration: String? {
        guard let ms = elapsedMs, ms > 0 else { return nil }
        let totalSec = Double(ms) / 1000.0
        if totalSec < 60 {
            return String(format: "%.1fs", totalSec)
        }
        let mins = Int(totalSec) / 60
        let secs = Int(totalSec) % 60
        return "\(mins)m \(secs)s"
    }
}

public struct SessionRaceRecord: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let initialPrompt: String
    public let sourceSessionId: String?
    public let sourceTurnIndex: Int?
    public let parentSessionId: String?
    public let workstreamId: String?
    public let projectId: String?
    public let isolationMode: SessionRaceIsolationMode
    public let blindMode: Bool
    public let blindRevealedAt: Int64?
    public let status: SessionRaceStatus
    public let winnerLaneId: String?
    public let winnerSessionId: String?
    public let createdAt: Int64
    public let updatedAt: Int64
    public let lanes: [SessionRaceLaneRecord]
    public let pendingApprovalsCount: Int?

    public init(
        id: String,
        title: String,
        initialPrompt: String = "",
        sourceSessionId: String? = nil,
        sourceTurnIndex: Int? = nil,
        parentSessionId: String? = nil,
        workstreamId: String? = nil,
        projectId: String? = nil,
        isolationMode: SessionRaceIsolationMode = .autoIsolated,
        blindMode: Bool = false,
        blindRevealedAt: Int64? = nil,
        status: SessionRaceStatus = .running,
        winnerLaneId: String? = nil,
        winnerSessionId: String? = nil,
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0,
        lanes: [SessionRaceLaneRecord] = [],
        pendingApprovalsCount: Int? = nil
    ) {
        self.id = id
        self.title = title
        self.initialPrompt = initialPrompt
        self.sourceSessionId = sourceSessionId
        self.sourceTurnIndex = sourceTurnIndex
        self.parentSessionId = parentSessionId
        self.workstreamId = workstreamId
        self.projectId = projectId
        self.isolationMode = isolationMode
        self.blindMode = blindMode
        self.blindRevealedAt = blindRevealedAt
        self.status = status
        self.winnerLaneId = winnerLaneId
        self.winnerSessionId = winnerSessionId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.lanes = lanes
        self.pendingApprovalsCount = pendingApprovalsCount
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, initialPrompt, sourceSessionId, sourceTurnIndex, parentSessionId
        case workstreamId, projectId, isolationMode, blindMode, blindRevealedAt
        case status, winnerLaneId, winnerSessionId, createdAt, updatedAt, lanes
        case pendingApprovalsCount
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.title = (try? c.decode(String.self, forKey: .title)) ?? self.id
        self.initialPrompt = (try? c.decode(String.self, forKey: .initialPrompt)) ?? ""
        self.sourceSessionId = try? c.decodeIfPresent(String.self, forKey: .sourceSessionId)
        self.sourceTurnIndex = try? c.decodeIfPresent(Int.self, forKey: .sourceTurnIndex)
        self.parentSessionId = try? c.decodeIfPresent(String.self, forKey: .parentSessionId)
        self.workstreamId = try? c.decodeIfPresent(String.self, forKey: .workstreamId)
        self.projectId = try? c.decodeIfPresent(String.self, forKey: .projectId)
        self.isolationMode = (try? c.decode(SessionRaceIsolationMode.self, forKey: .isolationMode)) ?? .autoIsolated
        self.blindMode = (try? c.decode(Bool.self, forKey: .blindMode)) ?? false
        self.blindRevealedAt = try? c.decodeIfPresent(Int64.self, forKey: .blindRevealedAt)
        self.status = (try? c.decode(SessionRaceStatus.self, forKey: .status)) ?? .running
        self.winnerLaneId = try? c.decodeIfPresent(String.self, forKey: .winnerLaneId)
        self.winnerSessionId = try? c.decodeIfPresent(String.self, forKey: .winnerSessionId)
        self.createdAt = (try? c.decode(Int64.self, forKey: .createdAt)) ?? 0
        self.updatedAt = (try? c.decode(Int64.self, forKey: .updatedAt)) ?? 0
        self.lanes = (try? c.decode([SessionRaceLaneRecord].self, forKey: .lanes)) ?? []
        self.pendingApprovalsCount = try? c.decodeIfPresent(Int.self, forKey: .pendingApprovalsCount)
    }

    /// True when Blind Mode is enabled AND models have NOT yet been revealed.
    /// UI MUST strictly hide model, provider, bot name, and branch identifiers while this is true.
    public var isBlindMasked: Bool {
        blindMode && (blindRevealedAt == nil || blindRevealedAt == 0)
    }

    /// Canonical blind-safe lane label (`"Lane A"`, `"Lane B"` when blind & unrevealed; real label once revealed).
    public func displayLaneLabel(for lane: SessionRaceLaneRecord) -> String {
        if isBlindMasked {
            let trimmed = lane.blindAlias.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? SessionRaceLaneRecord.defaultBlindAlias(for: lane.laneIndex) : trimmed
        }
        let trimmed = lane.label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if let botName = lane.botName, !botName.isEmpty { return botName }
        return lane.model.isEmpty ? lane.laneId : lane.model
    }

    /// Returns `nil` when blind & unrevealed so provider/model names NEVER leak in Blind Mode.
    public func displayLaneModelSummary(for lane: SessionRaceLaneRecord) -> String? {
        guard !isBlindMasked else { return nil }
        var parts: [String] = []
        if !lane.provider.isEmpty { parts.append(lane.provider) }
        if !lane.model.isEmpty { parts.append(lane.model) }
        if !lane.effort.isEmpty && lane.effort.lowercased() != "default" {
            parts.append(lane.effort)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// Returns `nil` when blind & unrevealed so branch names that might embed provider/model hints stay hidden.
    public func displayLaneBranch(for lane: SessionRaceLaneRecord) -> String? {
        guard !isBlindMasked else { return nil }
        guard let branch = lane.branchName?.trimmingCharacters(in: .whitespacesAndNewlines), !branch.isEmpty else {
            return nil
        }
        return branch
    }

    public var activeLanes: [SessionRaceLaneRecord] {
        lanes.filter { $0.status == .active }
    }

    public var canCancelRace: Bool {
        guard status != .decided && status != .archived else { return false }
        return status == .running || !activeLanes.isEmpty
    }

    public var canPickWinner: Bool {
        status != .decided && status != .archived && !activeLanes.isEmpty
    }
}

public struct SessionRacesListResponse: Codable, Sendable, Equatable {
    public let races: [SessionRaceRecord]

    public init(races: [SessionRaceRecord] = []) {
        self.races = races
    }

    private enum CodingKeys: String, CodingKey { case races }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.races = (try? c.decode([SessionRaceRecord].self, forKey: .races)) ?? []
    }
}

public struct SessionRaceDetailResponse: Codable, Sendable, Equatable {
    public let race: SessionRaceRecord
}

public struct SessionRaceRevealResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let race: SessionRaceRecord

    private enum CodingKeys: String, CodingKey { case ok, race }

    public init(ok: Bool = true, race: SessionRaceRecord) {
        self.ok = ok
        self.race = race
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.race = try c.decode(SessionRaceRecord.self, forKey: .race)
    }
}

public struct SessionRaceWinnerResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let race: SessionRaceRecord
    public let archivedSessionIds: [String]
    public let cleanedWorktreeIds: [String]
    public let cleanupWarnings: [String]?

    private enum CodingKeys: String, CodingKey {
        case ok, race, archivedSessionIds, cleanedWorktreeIds, cleanupWarnings
    }

    public init(
        ok: Bool = true,
        race: SessionRaceRecord,
        archivedSessionIds: [String] = [],
        cleanedWorktreeIds: [String] = [],
        cleanupWarnings: [String]? = nil
    ) {
        self.ok = ok
        self.race = race
        self.archivedSessionIds = archivedSessionIds
        self.cleanedWorktreeIds = cleanedWorktreeIds
        self.cleanupWarnings = cleanupWarnings
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.race = try c.decode(SessionRaceRecord.self, forKey: .race)
        self.archivedSessionIds = (try? c.decode([String].self, forKey: .archivedSessionIds)) ?? []
        self.cleanedWorktreeIds = (try? c.decode([String].self, forKey: .cleanedWorktreeIds)) ?? []
        self.cleanupWarnings = try? c.decodeIfPresent([String].self, forKey: .cleanupWarnings)
    }
}

public struct SessionRaceEliminateResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let race: SessionRaceRecord
    public let cancelledActiveRun: Bool
    public let cleanedWorktree: Bool

    private enum CodingKeys: String, CodingKey {
        case ok, race, cancelledActiveRun, cleanedWorktree
    }

    public init(
        ok: Bool = true,
        race: SessionRaceRecord,
        cancelledActiveRun: Bool = false,
        cleanedWorktree: Bool = false
    ) {
        self.ok = ok
        self.race = race
        self.cancelledActiveRun = cancelledActiveRun
        self.cleanedWorktree = cleanedWorktree
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.race = try c.decode(SessionRaceRecord.self, forKey: .race)
        self.cancelledActiveRun = (try? c.decode(Bool.self, forKey: .cancelledActiveRun)) ?? false
        self.cleanedWorktree = (try? c.decode(Bool.self, forKey: .cleanedWorktree)) ?? false
    }
}

// MARK: - Active L2 Approval Grants Protocol Models

public enum ApprovalGrantScopeKind: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case lane
    case tree
    case bot
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "lane": self = .lane
        case "tree": self = .tree
        case "bot": self = .bot
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .lane: return "lane"
        case .tree: return "tree"
        case .bot: return "bot"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "lane"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public struct ApprovalGrantRecord: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let scopeKind: ApprovalGrantScopeKind
    public let scopeId: String
    public let botId: String?
    public let matchedRule: String
    public let targetScope: String
    public let grantedBy: String
    public let createdAt: Int64
    public let expiresAt: Int64?
    /// Forward-compatible optional usage/hit telemetry when supplied by newer Hubs.
    public let usageCount: Int?

    public init(
        id: String,
        scopeKind: ApprovalGrantScopeKind,
        scopeId: String,
        botId: String? = nil,
        matchedRule: String,
        targetScope: String = "*",
        grantedBy: String = "owner",
        createdAt: Int64 = 0,
        expiresAt: Int64? = nil,
        usageCount: Int? = nil
    ) {
        self.id = id
        self.scopeKind = scopeKind
        self.scopeId = scopeId
        self.botId = botId
        self.matchedRule = matchedRule
        self.targetScope = targetScope
        self.grantedBy = grantedBy
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.usageCount = usageCount
    }

    private enum CodingKeys: String, CodingKey {
        case id, scopeKind, scopeId, botId, matchedRule, targetScope, grantedBy, createdAt, expiresAt
        case usageCount, hitCount
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.scopeKind = (try? c.decode(ApprovalGrantScopeKind.self, forKey: .scopeKind)) ?? .lane
        self.scopeId = (try? c.decode(String.self, forKey: .scopeId)) ?? ""
        self.botId = try? c.decodeIfPresent(String.self, forKey: .botId)
        self.matchedRule = (try? c.decode(String.self, forKey: .matchedRule)) ?? ""
        let rawTarget = (try? c.decode(String.self, forKey: .targetScope))?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.targetScope = (rawTarget?.isEmpty == false ? rawTarget! : "*")
        self.grantedBy = (try? c.decode(String.self, forKey: .grantedBy)) ?? "owner"
        self.createdAt = (try? c.decode(Int64.self, forKey: .createdAt)) ?? 0
        self.expiresAt = try? c.decodeIfPresent(Int64.self, forKey: .expiresAt)
        self.usageCount = (try? c.decodeIfPresent(Int.self, forKey: .usageCount))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .hitCount))
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(scopeKind, forKey: .scopeKind)
        try c.encode(scopeId, forKey: .scopeId)
        try c.encodeIfPresent(botId, forKey: .botId)
        try c.encode(matchedRule, forKey: .matchedRule)
        try c.encode(targetScope, forKey: .targetScope)
        try c.encode(grantedBy, forKey: .grantedBy)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encodeIfPresent(expiresAt, forKey: .expiresAt)
        try c.encodeIfPresent(usageCount, forKey: .usageCount)
    }

    public func isExpired(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        guard let exp = expiresAt, exp > 0 else { return false }
        return exp <= nowMs
    }

    public func remainingSeconds(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Int? {
        guard let exp = expiresAt, exp > 0 else { return nil }
        return max(0, Int((exp - nowMs) / 1000))
    }
}

public struct ApprovalGrantsListResponse: Codable, Sendable, Equatable {
    public let grants: [ApprovalGrantRecord]

    public init(grants: [ApprovalGrantRecord] = []) {
        self.grants = grants
    }

    private enum CodingKeys: String, CodingKey { case grants }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.grants = (try? c.decode([ApprovalGrantRecord].self, forKey: .grants)) ?? []
    }
}

public struct RevokeApprovalGrantResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let id: String
    public let revoked: Bool

    private enum CodingKeys: String, CodingKey { case ok, id, revoked }

    public init(ok: Bool = true, id: String, revoked: Bool = true) {
        self.ok = ok
        self.id = id
        self.revoked = revoked
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.revoked = (try? c.decode(Bool.self, forKey: .revoked)) ?? true
    }
}

// MARK: - Hub Drain & Lifecycle Maintenance Protocol Models

public struct HubDrainActiveJob: Codable, Sendable, Equatable, Identifiable {
    public var id: String { jobId }

    public let jobId: String
    public let runId: String
    public let sessionId: String
    public let botId: String
    public let nodeId: String
    public let state: String
    public let sessionTitle: String?

    public init(
        jobId: String,
        runId: String = "",
        sessionId: String,
        botId: String = "",
        nodeId: String = "",
        state: String = "running",
        sessionTitle: String? = nil
    ) {
        self.jobId = jobId
        self.runId = runId
        self.sessionId = sessionId
        self.botId = botId
        self.nodeId = nodeId
        self.state = state
        self.sessionTitle = sessionTitle
    }

    private enum CodingKeys: String, CodingKey {
        case jobId, runId, sessionId, botId, nodeId, state, sessionTitle
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.jobId = (try? c.decode(String.self, forKey: .jobId)) ?? UUID().uuidString
        self.runId = (try? c.decode(String.self, forKey: .runId)) ?? ""
        self.sessionId = (try? c.decode(String.self, forKey: .sessionId)) ?? ""
        self.botId = (try? c.decode(String.self, forKey: .botId)) ?? ""
        self.nodeId = (try? c.decode(String.self, forKey: .nodeId)) ?? ""
        self.state = (try? c.decode(String.self, forKey: .state)) ?? "running"
        self.sessionTitle = try? c.decodeIfPresent(String.self, forKey: .sessionTitle)
    }
}

public struct HubDrainStatus: Codable, Sendable, Equatable {
    public let ok: Bool
    public let draining: Bool
    public let drained: Bool
    public let reason: String?
    public let startedAt: Int64?
    public let autoUndrainAt: Int64?
    public let activeJobs: [HubDrainActiveJob]
    public let queuedTurns: Int
    public let waitedMs: Int?

    public init(
        ok: Bool = true,
        draining: Bool,
        drained: Bool = true,
        reason: String? = nil,
        startedAt: Int64? = nil,
        autoUndrainAt: Int64? = nil,
        activeJobs: [HubDrainActiveJob] = [],
        queuedTurns: Int = 0,
        waitedMs: Int? = nil
    ) {
        self.ok = ok
        self.draining = draining
        self.drained = drained
        self.reason = reason
        self.startedAt = startedAt
        self.autoUndrainAt = autoUndrainAt
        self.activeJobs = activeJobs
        self.queuedTurns = queuedTurns
        self.waitedMs = waitedMs
    }

    private enum CodingKeys: String, CodingKey {
        case ok, draining, drained, reason, startedAt, autoUndrainAt, activeJobs, queuedTurns, waitedMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.draining = (try? c.decode(Bool.self, forKey: .draining)) ?? false
        let jobs = (try? c.decode([HubDrainActiveJob].self, forKey: .activeJobs)) ?? []
        self.activeJobs = jobs
        self.drained = (try? c.decode(Bool.self, forKey: .drained)) ?? jobs.isEmpty
        self.reason = try? c.decodeIfPresent(String.self, forKey: .reason)
        self.startedAt = try? c.decodeIfPresent(Int64.self, forKey: .startedAt)
        self.autoUndrainAt = try? c.decodeIfPresent(Int64.self, forKey: .autoUndrainAt)
        self.queuedTurns = (try? c.decode(Int.self, forKey: .queuedTurns)) ?? 0
        self.waitedMs = try? c.decodeIfPresent(Int.self, forKey: .waitedMs)
    }

    /// Distinct active session count blocking drain completion.
    public var activeSessionCount: Int {
        let unique = Set(activeJobs.map(\.sessionId).filter { !$0.isEmpty })
        return unique.isEmpty ? activeJobs.count : unique.count
    }
}

public struct HubUndrainResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let draining: Bool
    public let resumedQueuedTurns: Int

    public init(ok: Bool = true, draining: Bool = false, resumedQueuedTurns: Int = 0) {
        self.ok = ok
        self.draining = draining
        self.resumedQueuedTurns = resumedQueuedTurns
    }

    private enum CodingKeys: String, CodingKey { case ok, draining, resumedQueuedTurns }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.draining = (try? c.decode(Bool.self, forKey: .draining)) ?? false
        self.resumedQueuedTurns = (try? c.decode(Int.self, forKey: .resumedQueuedTurns)) ?? 0
    }
}

public struct HubBlockingActiveSession: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let botId: String?
    public let title: String?
    public let status: String

    public init(id: String, botId: String? = nil, title: String? = nil, status: String = "running") {
        self.id = id
        self.botId = botId
        self.title = title
        self.status = status
    }

    private enum CodingKeys: String, CodingKey { case id, botId, title, status }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.botId = try? c.decodeIfPresent(String.self, forKey: .botId)
        self.title = try? c.decodeIfPresent(String.self, forKey: .title)
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "running"
    }
}

public struct HubRestartReceipt: Codable, Sendable, Equatable {
    public let ok: Bool
    public let mode: String?
    public let operationId: String
    public let action: String
    public let profile: String?
    public let target: String?
    public let status: String?
    public let detached: Bool?

    public init(
        ok: Bool = true,
        mode: String? = "async_handoff",
        operationId: String,
        action: String = "restart",
        profile: String? = nil,
        target: String? = "all",
        status: String? = "pending",
        detached: Bool? = true
    ) {
        self.ok = ok
        self.mode = mode
        self.operationId = operationId
        self.action = action
        self.profile = profile
        self.target = target
        self.status = status
        self.detached = detached
    }

    private enum CodingKeys: String, CodingKey {
        case ok, mode, operationId, action, profile, target, status, detached
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.mode = try? c.decodeIfPresent(String.self, forKey: .mode)
        self.operationId = (try? c.decode(String.self, forKey: .operationId)) ?? ""
        self.action = (try? c.decode(String.self, forKey: .action)) ?? "restart"
        self.profile = try? c.decodeIfPresent(String.self, forKey: .profile)
        self.target = try? c.decodeIfPresent(String.self, forKey: .target)
        self.status = try? c.decodeIfPresent(String.self, forKey: .status)
        self.detached = try? c.decodeIfPresent(Bool.self, forKey: .detached)
    }
}

public struct HubLifecycleNodesSummary: Codable, Sendable, Equatable {
    public let total: Int
    public let online: Int
    public let onlineIds: [String]

    public init(total: Int = 0, online: Int = 0, onlineIds: [String] = []) {
        self.total = total
        self.online = online
        self.onlineIds = onlineIds
    }

    private enum CodingKeys: String, CodingKey { case total, online, onlineIds }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.total = (try? c.decode(Int.self, forKey: .total)) ?? 0
        self.online = (try? c.decode(Int.self, forKey: .online)) ?? 0
        self.onlineIds = (try? c.decode([String].self, forKey: .onlineIds)) ?? []
    }
}

public struct HubLifecycleOperationReport: Codable, Sendable, Equatable {
    public let id: String
    public let action: String
    public let status: String
    public let fromVersion: String?
    public let targetRef: String?
    public let createdAt: Int64?
    public let completedAt: Int64?

    public init(
        id: String,
        action: String,
        status: String,
        fromVersion: String? = nil,
        targetRef: String? = nil,
        createdAt: Int64? = nil,
        completedAt: Int64? = nil
    ) {
        self.id = id
        self.action = action
        self.status = status
        self.fromVersion = fromVersion
        self.targetRef = targetRef
        self.createdAt = createdAt
        self.completedAt = completedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, action, status, fromVersion, targetRef, createdAt, completedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.action = (try? c.decode(String.self, forKey: .action)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "pending"
        self.fromVersion = try? c.decodeIfPresent(String.self, forKey: .fromVersion)
        self.targetRef = try? c.decodeIfPresent(String.self, forKey: .targetRef)
        self.createdAt = try? c.decodeIfPresent(Int64.self, forKey: .createdAt)
        self.completedAt = try? c.decodeIfPresent(Int64.self, forKey: .completedAt)
    }
}

public struct HubLifecycleStatusFile: Codable, Sendable, Equatable {
    public let operationId: String
    public let action: String
    public let phase: String
    public let startedAt: Int64?
    public let updatedAt: Int64?
    public let completedAt: Int64?
    public let error: String?

    public init(
        operationId: String,
        action: String,
        phase: String,
        startedAt: Int64? = nil,
        updatedAt: Int64? = nil,
        completedAt: Int64? = nil,
        error: String? = nil
    ) {
        self.operationId = operationId
        self.action = action
        self.phase = phase
        self.startedAt = startedAt
        self.updatedAt = updatedAt
        self.completedAt = completedAt
        self.error = error
    }

    private enum CodingKeys: String, CodingKey {
        case operationId, action, phase, startedAt, updatedAt, completedAt, error
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.operationId = (try? c.decode(String.self, forKey: .operationId)) ?? ""
        self.action = (try? c.decode(String.self, forKey: .action)) ?? ""
        self.phase = (try? c.decode(String.self, forKey: .phase)) ?? "preparing"
        self.startedAt = try? c.decodeIfPresent(Int64.self, forKey: .startedAt)
        self.updatedAt = try? c.decodeIfPresent(Int64.self, forKey: .updatedAt)
        self.completedAt = try? c.decodeIfPresent(Int64.self, forKey: .completedAt)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

public struct HubLifecycleOperationEntry: Codable, Sendable, Equatable, Identifiable {
    public var id: String { operationId }

    public let operationId: String
    public let report: HubLifecycleOperationReport?
    public let statusFile: HubLifecycleStatusFile?

    public init(
        operationId: String,
        report: HubLifecycleOperationReport? = nil,
        statusFile: HubLifecycleStatusFile? = nil
    ) {
        self.operationId = operationId
        self.report = report
        self.statusFile = statusFile
    }

    private enum CodingKeys: String, CodingKey { case operationId, report, statusFile }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.operationId = (try? c.decode(String.self, forKey: .operationId)) ?? ""
        self.report = try? c.decodeIfPresent(HubLifecycleOperationReport.self, forKey: .report)
        self.statusFile = try? c.decodeIfPresent(HubLifecycleStatusFile.self, forKey: .statusFile)
    }
}

public struct HubLifecycleStatusResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let profile: String?
    public let currentVersion: String?
    public let nodes: HubLifecycleNodesSummary?
    public let operations: [HubLifecycleOperationEntry]

    public init(
        ok: Bool = true,
        profile: String? = nil,
        currentVersion: String? = nil,
        nodes: HubLifecycleNodesSummary? = nil,
        operations: [HubLifecycleOperationEntry] = []
    ) {
        self.ok = ok
        self.profile = profile
        self.currentVersion = currentVersion
        self.nodes = nodes
        self.operations = operations
    }

    private enum CodingKeys: String, CodingKey {
        case ok, profile, currentVersion, nodes, operations
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.profile = try? c.decodeIfPresent(String.self, forKey: .profile)
        self.currentVersion = try? c.decodeIfPresent(String.self, forKey: .currentVersion)
        self.nodes = try? c.decodeIfPresent(HubLifecycleNodesSummary.self, forKey: .nodes)
        self.operations = (try? c.decode([HubLifecycleOperationEntry].self, forKey: .operations)) ?? []
    }
}

// MARK: - Structured Hub Maintenance Error (409 ACTIVE_SESSIONS_RUNNING & Biometric Gate)

public enum HubMaintenanceError: Error, Sendable, Equatable, LocalizedError {
    case activeSessionsRunning(message: String, activeSessions: [HubBlockingActiveSession])
    case biometricRejected(String)
    case launcherUnavailable(String)
    case unsupportedByHub
    case offline
    case httpError(status: Int, message: String)

    public var errorDescription: String? {
        switch self {
        case .activeSessionsRunning(let message, let sessions):
            if !sessions.isEmpty {
                return "Cannot restart while \(sessions.count) active session(s) are running."
            }
            return message
        case .biometricRejected(let reason):
            return reason
        case .launcherUnavailable(let message):
            return message
        case .unsupportedByHub:
            return "This Hub version does not support remote lifecycle controls."
        case .offline:
            return "Hub is currently offline."
        case .httpError(let status, let message):
            return message.isEmpty ? "HTTP \(status)" : message
        }
    }

    /// Parses Hub HTTP error responses (`409 ACTIVE_SESSIONS_RUNNING`, `404`, or generic error payloads).
    public static func parseHttpFailure(status: Int, body: Data) -> HubMaintenanceError {
        struct ErrorEnvelope: Decodable {
            let error: String?
            let message: String?
            let activeSessions: [HubBlockingActiveSession]?
        }

        if status == 404 {
            return .unsupportedByHub
        }

        if let parsed = try? JSONDecoder().decode(ErrorEnvelope.self, from: body) {
            let code = (parsed.error ?? "").uppercased()
            let msg = parsed.message ?? String(data: body, encoding: .utf8) ?? "HTTP \(status)"
            if status == 409 && (code == "ACTIVE_SESSIONS_RUNNING" || parsed.activeSessions != nil) {
                return .activeSessionsRunning(
                    message: msg,
                    activeSessions: parsed.activeSessions ?? []
                )
            }
            if code == "LIFECYCLE_LAUNCHER_UNAVAILABLE" {
                return .launcherUnavailable(msg)
            }
            return .httpError(status: status, message: msg)
        }

        let rawText = (String(data: body, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if status == 409 && rawText.localizedCaseInsensitiveContains("ACTIVE_SESSIONS_RUNNING") {
            return .activeSessionsRunning(message: rawText, activeSessions: [])
        }
        return .httpError(status: status, message: rawText.isEmpty ? "HTTP \(status)" : rawText)
    }
}
