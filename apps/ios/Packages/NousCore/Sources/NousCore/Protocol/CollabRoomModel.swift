import Foundation

// MARK: - CollabRoom Enums (Forward-Compatible RawRepresentable)

public enum CollabRoomKind: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case swarm
    case group
    case council
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "swarm": self = .swarm
        case "group": self = .group
        case "council": self = .council
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .swarm: return "swarm"
        case .group: return "group"
        case .council: return "council"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "group"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }

    public static let standardCases: [CollabRoomKind] = [.group, .council, .swarm]
}

public enum CollabFloorPolicy: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case directed
    case council
    case open
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "directed": self = .directed
        case "council": self = .council
        case "open": self = .open
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .directed: return "directed"
        case .council: return "council"
        case .open: return "open"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "directed"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }

    public static let standardCases: [CollabFloorPolicy] = [.directed, .council, .open]
}

public enum CollabRoomStatus: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case active
    case paused
    case review
    case done
    case archived
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "active": self = .active
        case "paused": self = .paused
        case "review": self = .review
        case "done": self = .done
        case "archived": self = .archived
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .active: return "active"
        case .paused: return "paused"
        case .review: return "review"
        case .done: return "done"
        case .archived: return "archived"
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

public enum CollabMemberRuntime: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case piInproc
    case nousBot
    case federationPeer
    case externalSwarm
    case owner
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "pi_inproc": self = .piInproc
        case "nous_bot": self = .nousBot
        case "federation_peer": self = .federationPeer
        case "external_swarm": self = .externalSwarm
        case "owner": self = .owner
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .piInproc: return "pi_inproc"
        case .nousBot: return "nous_bot"
        case "federation_peer": return "federation_peer"
        case .externalSwarm: return "external_swarm"
        case .owner: return "owner"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "nous_bot"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum CollabMemberRole: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case owner
    case coordinator
    case researcher
    case coder
    case reviewer
    case specialist
    case bot
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "owner": self = .owner
        case "coordinator": self = .coordinator
        case "researcher": self = .researcher
        case "coder": self = .coder
        case "reviewer": self = .reviewer
        case "specialist": self = .specialist
        case "bot": self = .bot
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .owner: return "owner"
        case .coordinator: return "coordinator"
        case .researcher: return "researcher"
        case .coder: return "coder"
        case .reviewer: return "reviewer"
        case .specialist: return "specialist"
        case .bot: return "bot"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "bot"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum CollabMemberState: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case working
    case waiting
    case idle
    case blocked
    case done
    case error
    case killed
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "working": self = .working
        case "waiting": self = .waiting
        case "idle": self = .idle
        case "blocked": self = .blocked
        case "done": self = .done
        case "error": self = .error
        case "killed": self = .killed
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .working: return "working"
        case .waiting: return "waiting"
        case .idle: return "idle"
        case .blocked: return "blocked"
        case .done: return "done"
        case .error: return "error"
        case .killed: return "killed"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "idle"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum CollabWorkspaceMode: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case inherit
    case readonly
    case worktreeCow
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "inherit": self = .inherit
        case "readonly": self = .readonly
        case "worktree_cow": self = .worktreeCow
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .inherit: return "inherit"
        case .readonly: return "readonly"
        case .worktreeCow: return "worktree_cow"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "inherit"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum CollabBoardPostKind: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case chat
    case brief
    case finding
    case critique
    case decision
    case handoff
    case synthesis
    case taskReport
    case stallNudge
    case system
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "chat": self = .chat
        case "brief": self = .brief
        case "finding": self = .finding
        case "critique": self = .critique
        case "decision": self = .decision
        case "handoff": self = .handoff
        case "synthesis": self = .synthesis
        case "task_report": self = .taskReport
        case "stall_nudge": self = .stallNudge
        case "system": self = .system
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .chat: return "chat"
        case .brief: return "brief"
        case .finding: return "finding"
        case .critique: return "critique"
        case .decision: return "decision"
        case .handoff: return "handoff"
        case .synthesis: return "synthesis"
        case .taskReport: return "task_report"
        case .stallNudge: return "stall_nudge"
        case .system: return "system"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "chat"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum CollabTaskStatus: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case todo
    case running
    case review
    case done
    case failed
    case cancelled
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "todo": self = .todo
        case "running": self = .running
        case "review": self = .review
        case "done": self = .done
        case "failed": self = .failed
        case "cancelled": self = .cancelled
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .todo: return "todo"
        case .running: return "running"
        case .review: return "review"
        case .done: return "done"
        case .failed: return "failed"
        case .cancelled: return "cancelled"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "todo"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum CollabCouncilStage: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case idle
    case blind
    case critique
    case synthesis
    case decided
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "idle": self = .idle
        case "blind": self = .blind
        case "critique": self = .critique
        case "synthesis": self = .synthesis
        case "decided": self = .decided
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .idle: return "idle"
        case .blind: return "blind"
        case .critique: return "critique"
        case .synthesis: return "synthesis"
        case .decided: return "decided"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "idle"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum CollabStallCause: RawRepresentable, Codable, Sendable, Equatable, Hashable {
    case unansweredMention
    case orphanedResult
    case circularWait
    case silentWorkerTimeout
    case ownerAttention
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "unanswered_mention": self = .unansweredMention
        case "orphaned_result": self = .orphanedResult
        case "circular_wait": self = .circularWait
        case "silent_worker_timeout": self = .silentWorkerTimeout
        case "owner_attention": self = .ownerAttention
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .unansweredMention: return "unanswered_mention"
        case .orphanedResult: return "orphaned_result"
        case .circularWait: return "circular_wait"
        case .silentWorkerTimeout: return "silent_worker_timeout"
        case .ownerAttention: return "owner_attention"
        case .unknown(let raw): return raw
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "owner_attention"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

// MARK: - Core Records

public struct CollabMemberUsage: Codable, Sendable, Equatable, Hashable {
    public let inputTokens: Int
    public let cachedTokens: Int
    public let outputTokens: Int
    public let costUsd: Double

    public init(
        inputTokens: Int = 0,
        cachedTokens: Int = 0,
        outputTokens: Int = 0,
        costUsd: Double = 0
    ) {
        self.inputTokens = inputTokens
        self.cachedTokens = cachedTokens
        self.outputTokens = outputTokens
        self.costUsd = costUsd
    }

    private enum CodingKeys: String, CodingKey {
        case inputTokens, cachedTokens, outputTokens, costUsd
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.inputTokens = (try? c.decodeIfPresent(Int.self, forKey: .inputTokens)) ?? 0
        self.cachedTokens = (try? c.decodeIfPresent(Int.self, forKey: .cachedTokens)) ?? 0
        self.outputTokens = (try? c.decodeIfPresent(Int.self, forKey: .outputTokens)) ?? 0
        self.costUsd = (try? c.decodeIfPresent(Double.self, forKey: .costUsd)) ?? 0
    }

    public var totalTokens: Int {
        inputTokens + outputTokens
    }
}

public struct CollabRoomUsageTotals: Codable, Sendable, Equatable, Hashable {
    public let inputTokens: Int
    public let cachedTokens: Int
    public let outputTokens: Int
    public let totalTokens: Int
    public let costUsd: Double

    public init(
        inputTokens: Int = 0,
        cachedTokens: Int = 0,
        outputTokens: Int = 0,
        totalTokens: Int? = nil,
        costUsd: Double = 0
    ) {
        self.inputTokens = inputTokens
        self.cachedTokens = cachedTokens
        self.outputTokens = outputTokens
        self.totalTokens = totalTokens ?? (inputTokens + outputTokens)
        self.costUsd = costUsd
    }

    private enum CodingKeys: String, CodingKey {
        case inputTokens, cachedTokens, outputTokens, totalTokens, costUsd
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let inp = (try? c.decodeIfPresent(Int.self, forKey: .inputTokens)) ?? 0
        let cached = (try? c.decodeIfPresent(Int.self, forKey: .cachedTokens)) ?? 0
        let out = (try? c.decodeIfPresent(Int.self, forKey: .outputTokens)) ?? 0
        self.inputTokens = inp
        self.cachedTokens = cached
        self.outputTokens = out
        self.totalTokens = (try? c.decodeIfPresent(Int.self, forKey: .totalTokens)) ?? (inp + out)
        self.costUsd = (try? c.decodeIfPresent(Double.self, forKey: .costUsd)) ?? 0
    }
}

public struct CollabMemberRecord: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { memberId }

    public let memberId: String
    public let roomId: String
    public let handle: String
    public let displayName: String
    public let role: CollabMemberRole
    public let runtimeKind: CollabMemberRuntime
    public let botId: String?
    public let nodeId: String?
    public let peerId: String?
    public let privateSessionId: String?
    public let provider: String?
    public let model: String?
    public let effort: String?
    public let workspaceMode: CollabWorkspaceMode
    public let worktreeBranch: String?
    public let channels: [String]
    public let state: CollabMemberState
    public let lastReadSeq: Int
    public let lastPostSeq: Int
    public let lastActivityAt: Int64
    public let usage: CollabMemberUsage?

    public init(
        memberId: String,
        roomId: String,
        handle: String,
        displayName: String,
        role: CollabMemberRole = .bot,
        runtimeKind: CollabMemberRuntime = .nousBot,
        botId: String? = nil,
        nodeId: String? = nil,
        peerId: String? = nil,
        privateSessionId: String? = nil,
        provider: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        workspaceMode: CollabWorkspaceMode = .inherit,
        worktreeBranch: String? = nil,
        channels: [String] = ["main"],
        state: CollabMemberState = .idle,
        lastReadSeq: Int = 0,
        lastPostSeq: Int = 0,
        lastActivityAt: Int64 = 0,
        usage: CollabMemberUsage? = nil
    ) {
        self.memberId = memberId
        self.roomId = roomId
        self.handle = handle
        self.displayName = displayName
        self.role = role
        self.runtimeKind = runtimeKind
        self.botId = botId
        self.nodeId = nodeId
        self.peerId = peerId
        self.privateSessionId = privateSessionId
        self.provider = provider
        self.model = model
        self.effort = effort
        self.workspaceMode = workspaceMode
        self.worktreeBranch = worktreeBranch
        self.channels = channels.isEmpty ? ["main"] : channels
        self.state = state
        self.lastReadSeq = lastReadSeq
        self.lastPostSeq = lastPostSeq
        self.lastActivityAt = lastActivityAt
        self.usage = usage
    }

    private enum CodingKeys: String, CodingKey {
        case memberId, roomId, handle, displayName, role, runtimeKind
        case botId, nodeId, peerId, privateSessionId, provider, model, effort
        case workspaceMode, worktreeBranch, channels, state
        case lastReadSeq, lastPostSeq, lastActivityAt, usage
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.memberId = try c.decode(String.self, forKey: .memberId)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.handle = try c.decode(String.self, forKey: .handle)
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? self.handle
        self.role = (try? c.decode(CollabMemberRole.self, forKey: .role)) ?? .bot
        self.runtimeKind = (try? c.decode(CollabMemberRuntime.self, forKey: .runtimeKind)) ?? .nousBot
        self.botId = try? c.decodeIfPresent(String.self, forKey: .botId)
        self.nodeId = try? c.decodeIfPresent(String.self, forKey: .nodeId)
        self.peerId = try? c.decodeIfPresent(String.self, forKey: .peerId)
        self.privateSessionId = try? c.decodeIfPresent(String.self, forKey: .privateSessionId)
        self.provider = try? c.decodeIfPresent(String.self, forKey: .provider)
        self.model = try? c.decodeIfPresent(String.self, forKey: .model)
        self.effort = try? c.decodeIfPresent(String.self, forKey: .effort)
        self.workspaceMode = (try? c.decode(CollabWorkspaceMode.self, forKey: .workspaceMode)) ?? .inherit
        self.worktreeBranch = try? c.decodeIfPresent(String.self, forKey: .worktreeBranch)
        let decodedChannels = (try? c.decodeIfPresent([String].self, forKey: .channels)) ?? ["main"]
        self.channels = decodedChannels.isEmpty ? ["main"] : decodedChannels
        self.state = (try? c.decode(CollabMemberState.self, forKey: .state)) ?? .idle
        self.lastReadSeq = (try? c.decodeIfPresent(Int.self, forKey: .lastReadSeq)) ?? 0
        self.lastPostSeq = (try? c.decodeIfPresent(Int.self, forKey: .lastPostSeq)) ?? 0
        self.lastActivityAt = (try? c.decodeIfPresent(Int64.self, forKey: .lastActivityAt)) ?? 0
        self.usage = try? c.decodeIfPresent(CollabMemberUsage.self, forKey: .usage)
    }

    public var isOwner: Bool {
        role == .owner || runtimeKind == .owner
    }
}

public struct CollabPrivateTraceRef: Codable, Sendable, Equatable, Hashable {
    public let sessionId: String?
    public let subagentId: String?
    public let turnIndex: Int?
    public let stepCount: Int?
    public let durationMs: Int64?

    public init(
        sessionId: String? = nil,
        subagentId: String? = nil,
        turnIndex: Int? = nil,
        stepCount: Int? = nil,
        durationMs: Int64? = nil
    ) {
        self.sessionId = sessionId
        self.subagentId = subagentId
        self.turnIndex = turnIndex
        self.stepCount = stepCount
        self.durationMs = durationMs
    }
}

public struct CollabBoardPost: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { "\(roomId):\(seq)" }

    public let seq: Int
    public let roomId: String
    public let channel: String
    public let authorId: String
    public let authorHandle: String
    public let authorDisplayName: String
    public let authorModelBadge: String?
    public let kind: CollabBoardPostKind
    public let mentions: [String]
    public let blindRoundId: String?
    public let revealed: Bool
    public let content: String
    public let privateTraceRef: CollabPrivateTraceRef?
    public let createdAt: Int64

    public init(
        seq: Int,
        roomId: String,
        channel: String = "main",
        authorId: String,
        authorHandle: String,
        authorDisplayName: String,
        authorModelBadge: String? = nil,
        kind: CollabBoardPostKind = .chat,
        mentions: [String] = [],
        blindRoundId: String? = nil,
        revealed: Bool = true,
        content: String,
        privateTraceRef: CollabPrivateTraceRef? = nil,
        createdAt: Int64 = 0
    ) {
        self.seq = seq
        self.roomId = roomId
        self.channel = channel
        self.authorId = authorId
        self.authorHandle = authorHandle
        self.authorDisplayName = authorDisplayName
        self.authorModelBadge = authorModelBadge
        self.kind = kind
        self.mentions = mentions
        self.blindRoundId = blindRoundId
        self.revealed = revealed
        self.content = content
        self.privateTraceRef = privateTraceRef
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case seq, roomId, channel, authorId, authorHandle, authorDisplayName
        case authorModelBadge, kind, mentions, blindRoundId, revealed
        case content, privateTraceRef, createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.seq = try c.decode(Int.self, forKey: .seq)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.channel = (try? c.decodeIfPresent(String.self, forKey: .channel)) ?? "main"
        self.authorId = (try? c.decode(String.self, forKey: .authorId)) ?? ""
        self.authorHandle = (try? c.decode(String.self, forKey: .authorHandle)) ?? "member"
        self.authorDisplayName = (try? c.decode(String.self, forKey: .authorDisplayName)) ?? self.authorHandle
        self.authorModelBadge = try? c.decodeIfPresent(String.self, forKey: .authorModelBadge)
        self.kind = (try? c.decode(CollabBoardPostKind.self, forKey: .kind)) ?? .chat
        self.mentions = (try? c.decodeIfPresent([String].self, forKey: .mentions)) ?? []
        self.blindRoundId = try? c.decodeIfPresent(String.self, forKey: .blindRoundId)
        self.revealed = (try? c.decodeIfPresent(Bool.self, forKey: .revealed)) ?? true
        self.content = (try? c.decode(String.self, forKey: .content)) ?? ""
        self.privateTraceRef = try? c.decodeIfPresent(CollabPrivateTraceRef.self, forKey: .privateTraceRef)
        self.createdAt = (try? c.decodeIfPresent(Int64.self, forKey: .createdAt)) ?? 0
    }

    public func withRevealed(_ isRevealed: Bool) -> CollabBoardPost {
        CollabBoardPost(
            seq: seq,
            roomId: roomId,
            channel: channel,
            authorId: authorId,
            authorHandle: authorHandle,
            authorDisplayName: authorDisplayName,
            authorModelBadge: authorModelBadge,
            kind: kind,
            mentions: mentions,
            blindRoundId: blindRoundId,
            revealed: isRevealed,
            content: content,
            privateTraceRef: privateTraceRef,
            createdAt: createdAt
        )
    }
}

public struct CollabDecisionRecord: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let summary: String
    public let decidedBy: String
    public let atSeq: Int
    public let createdAt: Int64

    public init(
        id: String,
        summary: String,
        decidedBy: String,
        atSeq: Int = 0,
        createdAt: Int64 = 0
    ) {
        self.id = id
        self.summary = summary
        self.decidedBy = decidedBy
        self.atSeq = atSeq
        self.createdAt = createdAt
    }
}

public struct CollabOpenQuestion: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let question: String
    public let raisedBy: String
    public let resolved: Bool
    public let resolvedAtSeq: Int?

    public init(
        id: String,
        question: String,
        raisedBy: String,
        resolved: Bool = false,
        resolvedAtSeq: Int? = nil
    ) {
        self.id = id
        self.question = question
        self.raisedBy = raisedBy
        self.resolved = resolved
        self.resolvedAtSeq = resolvedAtSeq
    }

    private enum CodingKeys: String, CodingKey {
        case id, question, raisedBy, resolved, resolvedAtSeq
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.question = try c.decode(String.self, forKey: .question)
        self.raisedBy = (try? c.decode(String.self, forKey: .raisedBy)) ?? "owner"
        self.resolved = (try? c.decodeIfPresent(Bool.self, forKey: .resolved)) ?? false
        self.resolvedAtSeq = try? c.decodeIfPresent(Int.self, forKey: .resolvedAtSeq)
    }
}

public struct CollabTaskExecutionRef: Codable, Sendable, Equatable, Hashable {
    public let sessionId: String?
    public let subagentId: String?
    public let runId: String?
    public let worktreeBranch: String?
    public let commitSha: String?

    public init(
        sessionId: String? = nil,
        subagentId: String? = nil,
        runId: String? = nil,
        worktreeBranch: String? = nil,
        commitSha: String? = nil
    ) {
        self.sessionId = sessionId
        self.subagentId = subagentId
        self.runId = runId
        self.worktreeBranch = worktreeBranch
        self.commitSha = commitSha
    }
}

public struct CollabTaskNode: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { taskId }

    public let taskId: String
    public let title: String
    public let assigneeHandle: String?
    public let dependsOn: [String]
    public let status: CollabTaskStatus
    public let executionRef: CollabTaskExecutionRef?
    public let verifyCommand: String?
    public let verifyPassed: Bool?
    public let summary: String?

    public init(
        taskId: String,
        title: String,
        assigneeHandle: String? = nil,
        dependsOn: [String] = [],
        status: CollabTaskStatus = .todo,
        executionRef: CollabTaskExecutionRef? = nil,
        verifyCommand: String? = nil,
        verifyPassed: Bool? = nil,
        summary: String? = nil
    ) {
        self.taskId = taskId
        self.title = title
        self.assigneeHandle = assigneeHandle
        self.dependsOn = dependsOn
        self.status = status
        self.executionRef = executionRef
        self.verifyCommand = verifyCommand
        self.verifyPassed = verifyPassed
        self.summary = summary
    }

    private enum CodingKeys: String, CodingKey {
        case taskId, title, assigneeHandle, dependsOn, status
        case executionRef, verifyCommand, verifyPassed, summary
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.taskId = try c.decode(String.self, forKey: .taskId)
        self.title = (try? c.decode(String.self, forKey: .title)) ?? self.taskId
        self.assigneeHandle = try? c.decodeIfPresent(String.self, forKey: .assigneeHandle)
        self.dependsOn = (try? c.decodeIfPresent([String].self, forKey: .dependsOn)) ?? []
        self.status = (try? c.decode(CollabTaskStatus.self, forKey: .status)) ?? .todo
        self.executionRef = try? c.decodeIfPresent(CollabTaskExecutionRef.self, forKey: .executionRef)
        self.verifyCommand = try? c.decodeIfPresent(String.self, forKey: .verifyCommand)
        self.verifyPassed = try? c.decodeIfPresent(Bool.self, forKey: .verifyPassed)
        self.summary = try? c.decodeIfPresent(String.self, forKey: .summary)
    }
}

public struct CollabGoalBlackboard: Codable, Sendable, Equatable, Hashable {
    public let title: String?
    public let objective: String?
    public let acceptanceCriteria: [String]
    public let decisions: [CollabDecisionRecord]
    public let openQuestions: [CollabOpenQuestion]
    public let tasks: [CollabTaskNode]
    public let revision: Int

    public init(
        title: String? = nil,
        objective: String? = nil,
        acceptanceCriteria: [String] = [],
        decisions: [CollabDecisionRecord] = [],
        openQuestions: [CollabOpenQuestion] = [],
        tasks: [CollabTaskNode] = [],
        revision: Int = 0
    ) {
        self.title = title
        self.objective = objective
        self.acceptanceCriteria = acceptanceCriteria
        self.decisions = decisions
        self.openQuestions = openQuestions
        self.tasks = tasks
        self.revision = revision
    }

    private enum CodingKeys: String, CodingKey {
        case title, objective, acceptanceCriteria, decisions, openQuestions, tasks, revision
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.title = try? c.decodeIfPresent(String.self, forKey: .title)
        self.objective = try? c.decodeIfPresent(String.self, forKey: .objective)
        self.acceptanceCriteria = (try? c.decodeIfPresent([String].self, forKey: .acceptanceCriteria)) ?? []
        self.decisions = (try? c.decodeIfPresent([CollabDecisionRecord].self, forKey: .decisions)) ?? []
        self.openQuestions = (try? c.decodeIfPresent([CollabOpenQuestion].self, forKey: .openQuestions)) ?? []
        self.tasks = (try? c.decodeIfPresent([CollabTaskNode].self, forKey: .tasks)) ?? []
        self.revision = (try? c.decodeIfPresent(Int.self, forKey: .revision)) ?? 0
    }

    public var completedTaskCount: Int {
        tasks.filter { $0.status == .done }.count
    }

    public var openQuestionCount: Int {
        openQuestions.filter { !$0.resolved }.count
    }

    /// Tasks in `.todo` whose prerequisites are all `.done`.
    public var readyTasks: [CollabTaskNode] {
        let statusById = Dictionary(tasks.map { ($0.taskId, $0.status) }, uniquingKeysWith: { _, latest in latest })
        return tasks.filter { task in
            guard task.status == .todo else { return false }
            return task.dependsOn.allSatisfy { depId in statusById[depId] == .done }
        }
    }

    public func withUpdatedTask(_ task: CollabTaskNode, revision newRevision: Int) -> CollabGoalBlackboard {
        var nextTasks = tasks
        if let idx = nextTasks.firstIndex(where: { $0.taskId == task.taskId }) {
            nextTasks[idx] = task
        } else {
            nextTasks.append(task)
        }
        return CollabGoalBlackboard(
            title: title,
            objective: objective,
            acceptanceCriteria: acceptanceCriteria,
            decisions: decisions,
            openQuestions: openQuestions,
            tasks: nextTasks,
            revision: max(revision, newRevision)
        )
    }
}

public struct CollabRoomConfig: Codable, Sendable, Equatable, Hashable {
    public let maxAutoHops: Int
    public let maxBotTurnsSinceOwner: Int
    public let stallThresholdMs: Int64
    public let maxStallNudges: Int
    public let maxHeldRetries: Int
    public let dedupLcsRatio: Double
    public let dedupMinChars: Int
    public let spokenYieldMinMs: Int
    public let spokenYieldMaxMs: Int
    public let tokenBudget: Int?
    public let costBudgetUsd: Double?

    public init(
        maxAutoHops: Int = 5,
        maxBotTurnsSinceOwner: Int = 12,
        stallThresholdMs: Int64 = 180_000,
        maxStallNudges: Int = 3,
        maxHeldRetries: Int = 4,
        dedupLcsRatio: Double = 0.6,
        dedupMinChars: Int = 6,
        spokenYieldMinMs: Int = 1000,
        spokenYieldMaxMs: Int = 4000,
        tokenBudget: Int? = nil,
        costBudgetUsd: Double? = nil
    ) {
        self.maxAutoHops = maxAutoHops
        self.maxBotTurnsSinceOwner = maxBotTurnsSinceOwner
        self.stallThresholdMs = stallThresholdMs
        self.maxStallNudges = maxStallNudges
        self.maxHeldRetries = maxHeldRetries
        self.dedupLcsRatio = dedupLcsRatio
        self.dedupMinChars = dedupMinChars
        self.spokenYieldMinMs = spokenYieldMinMs
        self.spokenYieldMaxMs = spokenYieldMaxMs
        self.tokenBudget = tokenBudget
        self.costBudgetUsd = costBudgetUsd
    }

    private enum CodingKeys: String, CodingKey {
        case maxAutoHops, maxBotTurnsSinceOwner, stallThresholdMs, maxStallNudges
        case maxHeldRetries, dedupLcsRatio, dedupMinChars, spokenYieldMinMs
        case spokenYieldMaxMs, tokenBudget, costBudgetUsd
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.maxAutoHops = (try? c.decodeIfPresent(Int.self, forKey: .maxAutoHops)) ?? 5
        self.maxBotTurnsSinceOwner = (try? c.decodeIfPresent(Int.self, forKey: .maxBotTurnsSinceOwner)) ?? 12
        self.stallThresholdMs = (try? c.decodeIfPresent(Int64.self, forKey: .stallThresholdMs)) ?? 180_000
        self.maxStallNudges = (try? c.decodeIfPresent(Int.self, forKey: .maxStallNudges)) ?? 3
        self.maxHeldRetries = (try? c.decodeIfPresent(Int.self, forKey: .maxHeldRetries)) ?? 4
        self.dedupLcsRatio = (try? c.decodeIfPresent(Double.self, forKey: .dedupLcsRatio)) ?? 0.6
        self.dedupMinChars = (try? c.decodeIfPresent(Int.self, forKey: .dedupMinChars)) ?? 6
        self.spokenYieldMinMs = (try? c.decodeIfPresent(Int.self, forKey: .spokenYieldMinMs)) ?? 1000
        self.spokenYieldMaxMs = (try? c.decodeIfPresent(Int.self, forKey: .spokenYieldMaxMs)) ?? 4000
        self.tokenBudget = try? c.decodeIfPresent(Int.self, forKey: .tokenBudget)
        self.costBudgetUsd = try? c.decodeIfPresent(Double.self, forKey: .costBudgetUsd)
    }
}

public struct CollabRoomRecord: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let kind: CollabRoomKind
    public let title: String
    public let floorPolicy: CollabFloorPolicy
    public let status: CollabRoomStatus
    public let councilStage: CollabCouncilStage
    public let activeBlindRoundId: String?
    public let workstreamId: String?
    public let projectId: String?
    public let parentSessionId: String?
    public let goal: CollabGoalBlackboard
    public let config: CollabRoomConfig
    public let nextSeq: Int
    public let botTurnsSinceOwner: Int
    public let autoHopsSinceOwner: Int
    public let createdAt: Int64
    public let updatedAt: Int64

    public init(
        id: String,
        kind: CollabRoomKind = .group,
        title: String,
        floorPolicy: CollabFloorPolicy = .directed,
        status: CollabRoomStatus = .active,
        councilStage: CollabCouncilStage = .idle,
        activeBlindRoundId: String? = nil,
        workstreamId: String? = nil,
        projectId: String? = nil,
        parentSessionId: String? = nil,
        goal: CollabGoalBlackboard = CollabGoalBlackboard(),
        config: CollabRoomConfig = CollabRoomConfig(),
        nextSeq: Int = 1,
        botTurnsSinceOwner: Int = 0,
        autoHopsSinceOwner: Int = 0,
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.floorPolicy = floorPolicy
        self.status = status
        self.councilStage = councilStage
        self.activeBlindRoundId = activeBlindRoundId
        self.workstreamId = workstreamId
        self.projectId = projectId
        self.parentSessionId = parentSessionId
        self.goal = goal
        self.config = config
        self.nextSeq = nextSeq
        self.botTurnsSinceOwner = botTurnsSinceOwner
        self.autoHopsSinceOwner = autoHopsSinceOwner
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, kind, title, floorPolicy, status, councilStage, activeBlindRoundId
        case workstreamId, projectId, parentSessionId, goal, config
        case nextSeq, botTurnsSinceOwner, autoHopsSinceOwner, createdAt, updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.kind = (try? c.decode(CollabRoomKind.self, forKey: .kind)) ?? .group
        self.title = (try? c.decode(String.self, forKey: .title)) ?? self.id
        self.floorPolicy = (try? c.decode(CollabFloorPolicy.self, forKey: .floorPolicy)) ?? .directed
        self.status = (try? c.decode(CollabRoomStatus.self, forKey: .status)) ?? .active
        self.councilStage = (try? c.decode(CollabCouncilStage.self, forKey: .councilStage)) ?? .idle
        self.activeBlindRoundId = try? c.decodeIfPresent(String.self, forKey: .activeBlindRoundId)
        self.workstreamId = try? c.decodeIfPresent(String.self, forKey: .workstreamId)
        self.projectId = try? c.decodeIfPresent(String.self, forKey: .projectId)
        self.parentSessionId = try? c.decodeIfPresent(String.self, forKey: .parentSessionId)
        self.goal = (try? c.decodeIfPresent(CollabGoalBlackboard.self, forKey: .goal)) ?? CollabGoalBlackboard()
        self.config = (try? c.decodeIfPresent(CollabRoomConfig.self, forKey: .config)) ?? CollabRoomConfig()
        self.nextSeq = (try? c.decodeIfPresent(Int.self, forKey: .nextSeq)) ?? 1
        self.botTurnsSinceOwner = (try? c.decodeIfPresent(Int.self, forKey: .botTurnsSinceOwner)) ?? 0
        self.autoHopsSinceOwner = (try? c.decodeIfPresent(Int.self, forKey: .autoHopsSinceOwner)) ?? 0
        self.createdAt = (try? c.decodeIfPresent(Int64.self, forKey: .createdAt)) ?? 0
        self.updatedAt = (try? c.decodeIfPresent(Int64.self, forKey: .updatedAt)) ?? 0
    }

    public func withGoal(_ newGoal: CollabGoalBlackboard, updatedAt ts: Int64? = nil) -> CollabRoomRecord {
        CollabRoomRecord(
            id: id,
            kind: kind,
            title: title,
            floorPolicy: floorPolicy,
            status: status,
            councilStage: councilStage,
            activeBlindRoundId: activeBlindRoundId,
            workstreamId: workstreamId,
            projectId: projectId,
            parentSessionId: parentSessionId,
            goal: newGoal,
            config: config,
            nextSeq: nextSeq,
            botTurnsSinceOwner: botTurnsSinceOwner,
            autoHopsSinceOwner: autoHopsSinceOwner,
            createdAt: createdAt,
            updatedAt: ts ?? updatedAt
        )
    }

    public func withStatus(_ newStatus: CollabRoomStatus, updatedAt ts: Int64? = nil) -> CollabRoomRecord {
        CollabRoomRecord(
            id: id,
            kind: kind,
            title: title,
            floorPolicy: floorPolicy,
            status: newStatus,
            councilStage: councilStage,
            activeBlindRoundId: activeBlindRoundId,
            workstreamId: workstreamId,
            projectId: projectId,
            parentSessionId: parentSessionId,
            goal: goal,
            config: config,
            nextSeq: nextSeq,
            botTurnsSinceOwner: botTurnsSinceOwner,
            autoHopsSinceOwner: autoHopsSinceOwner,
            createdAt: createdAt,
            updatedAt: ts ?? updatedAt
        )
    }

    public func withCouncilStage(_ stage: CollabCouncilStage, updatedAt ts: Int64? = nil) -> CollabRoomRecord {
        CollabRoomRecord(
            id: id,
            kind: kind,
            title: title,
            floorPolicy: floorPolicy,
            status: status,
            councilStage: stage,
            activeBlindRoundId: activeBlindRoundId,
            workstreamId: workstreamId,
            projectId: projectId,
            parentSessionId: parentSessionId,
            goal: goal,
            config: config,
            nextSeq: nextSeq,
            botTurnsSinceOwner: botTurnsSinceOwner,
            autoHopsSinceOwner: autoHopsSinceOwner,
            createdAt: createdAt,
            updatedAt: ts ?? updatedAt
        )
    }
}

/// Summary row returned by `GET /api/v1/rooms` (extends `CollabRoomRecord` with live counts).
public struct CollabRoomSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { room.id }

    public let room: CollabRoomRecord
    public let memberCount: Int
    public let postCount: Int
    public let openTaskCount: Int

    public init(
        room: CollabRoomRecord,
        memberCount: Int = 0,
        postCount: Int = 0,
        openTaskCount: Int = 0
    ) {
        self.room = room
        self.memberCount = memberCount
        self.postCount = postCount
        self.openTaskCount = openTaskCount
    }

    private enum ExtraKeys: String, CodingKey {
        case memberCount, postCount, openTaskCount
    }

    public init(from decoder: any Decoder) throws {
        self.room = try CollabRoomRecord(from: decoder)
        let extra = try decoder.container(keyedBy: ExtraKeys.self)
        self.memberCount = (try? extra.decodeIfPresent(Int.self, forKey: .memberCount)) ?? 0
        self.postCount = (try? extra.decodeIfPresent(Int.self, forKey: .postCount)) ?? 0
        self.openTaskCount = (try? extra.decodeIfPresent(Int.self, forKey: .openTaskCount))
            ?? self.room.goal.tasks.filter { $0.status != .done && $0.status != .cancelled }.count
    }

    public func encode(to encoder: any Encoder) throws {
        try room.encode(to: encoder)
        var extra = encoder.container(keyedBy: ExtraKeys.self)
        try extra.encode(memberCount, forKey: .memberCount)
        try extra.encode(postCount, forKey: .postCount)
        try extra.encode(openTaskCount, forKey: .openTaskCount)
    }

    public var isLiveActive: Bool {
        room.status == .active || room.status == .review
    }
}

// MARK: - Streaming Events (Discriminated Union on `type`)

public enum CollabRoomEvent: Codable, Sendable, Equatable, Hashable {
    case roomState(room: CollabRoomRecord, members: [CollabMemberRecord]?, timestamp: Int64?)
    case memberUpsert(member: CollabMemberRecord, timestamp: Int64?)
    case memberRemoved(roomId: String, memberId: String, handle: String?, reason: String?, timestamp: Int64?)
    case boardPost(post: CollabBoardPost, timestamp: Int64?)
    case councilRevealed(roomId: String, blindRoundId: String, revealedSeqs: [Int], councilStage: CollabCouncilStage, timestamp: Int64?)
    case goalUpdated(roomId: String, goal: CollabGoalBlackboard, timestamp: Int64?)
    case taskUpdated(roomId: String, task: CollabTaskNode, revision: Int, timestamp: Int64?)
    case stallNudge(roomId: String, targetHandle: String, cause: CollabStallCause, citedSeqs: [Int], message: String, nudgeCount: Int, escalatedToOwner: Bool, timestamp: Int64?)
    case roomClosed(roomId: String, status: CollabRoomStatus, reason: String?, timestamp: Int64?)
    case unknown(type: String)

    private enum CodingKeys: String, CodingKey {
        case type
        case room, members, member
        case roomId, memberId, handle, reason
        case post
        case blindRoundId, revealedSeqs, councilStage
        case goal
        case task, revision
        case targetHandle, cause, citedSeqs, message, nudgeCount, escalatedToOwner
        case status
        case timestamp
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let type = try c.decode(String.self, forKey: .type)
        let ts = try? c.decodeIfPresent(Int64.self, forKey: .timestamp)
        switch type {
        case "room_state":
            let room = try c.decode(CollabRoomRecord.self, forKey: .room)
            let members = try? c.decodeIfPresent([CollabMemberRecord].self, forKey: .members)
            self = .roomState(room: room, members: members, timestamp: ts)
        case "member_upsert":
            let member = try c.decode(CollabMemberRecord.self, forKey: .member)
            self = .memberUpsert(member: member, timestamp: ts)
        case "member_removed":
            let roomId = try c.decode(String.self, forKey: .roomId)
            let memberId = try c.decode(String.self, forKey: .memberId)
            let handle = try? c.decodeIfPresent(String.self, forKey: .handle)
            let reason = try? c.decodeIfPresent(String.self, forKey: .reason)
            self = .memberRemoved(roomId: roomId, memberId: memberId, handle: handle, reason: reason, timestamp: ts)
        case "board_post":
            let post = try c.decode(CollabBoardPost.self, forKey: .post)
            self = .boardPost(post: post, timestamp: ts)
        case "council_revealed":
            let roomId = try c.decode(String.self, forKey: .roomId)
            let blindRoundId = try c.decode(String.self, forKey: .blindRoundId)
            let revealedSeqs = (try? c.decodeIfPresent([Int].self, forKey: .revealedSeqs)) ?? []
            let stage = (try? c.decode(CollabCouncilStage.self, forKey: .councilStage)) ?? .critique
            self = .councilRevealed(
                roomId: roomId,
                blindRoundId: blindRoundId,
                revealedSeqs: revealedSeqs,
                councilStage: stage,
                timestamp: ts
            )
        case "goal_updated":
            let roomId = try c.decode(String.self, forKey: .roomId)
            let goal = try c.decode(CollabGoalBlackboard.self, forKey: .goal)
            self = .goalUpdated(roomId: roomId, goal: goal, timestamp: ts)
        case "task_updated":
            let roomId = try c.decode(String.self, forKey: .roomId)
            let task = try c.decode(CollabTaskNode.self, forKey: .task)
            let revision = (try? c.decodeIfPresent(Int.self, forKey: .revision)) ?? 0
            self = .taskUpdated(roomId: roomId, task: task, revision: revision, timestamp: ts)
        case "stall_nudge":
            let roomId = try c.decode(String.self, forKey: .roomId)
            let targetHandle = try c.decode(String.self, forKey: .targetHandle)
            let cause = (try? c.decode(CollabStallCause.self, forKey: .cause)) ?? .ownerAttention
            let citedSeqs = (try? c.decodeIfPresent([Int].self, forKey: .citedSeqs)) ?? []
            let message = try c.decode(String.self, forKey: .message)
            let nudgeCount = (try? c.decodeIfPresent(Int.self, forKey: .nudgeCount)) ?? 1
            let escalatedToOwner = (try? c.decodeIfPresent(Bool.self, forKey: .escalatedToOwner)) ?? false
            self = .stallNudge(
                roomId: roomId,
                targetHandle: targetHandle,
                cause: cause,
                citedSeqs: citedSeqs,
                message: message,
                nudgeCount: nudgeCount,
                escalatedToOwner: escalatedToOwner,
                timestamp: ts
            )
        case "room_closed":
            let roomId = try c.decode(String.self, forKey: .roomId)
            let status = (try? c.decode(CollabRoomStatus.self, forKey: .status)) ?? .archived
            let reason = try? c.decodeIfPresent(String.self, forKey: .reason)
            self = .roomClosed(roomId: roomId, status: status, reason: reason, timestamp: ts)
        default:
            self = .unknown(type: type)
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .roomState(let room, let members, let ts):
            try c.encode("room_state", forKey: .type)
            try c.encode(room, forKey: .room)
            try c.encodeIfPresent(members, forKey: .members)
            try c.encodeIfPresent(ts, forKey: .timestamp)
        case .memberUpsert(let member, let ts):
            try c.encode("member_upsert", forKey: .type)
            try c.encode(member, forKey: .member)
            try c.encodeIfPresent(ts, forKey: .timestamp)
        case .memberRemoved(let roomId, let memberId, let handle, let reason, let ts):
            try c.encode("member_removed", forKey: .type)
            try c.encode(roomId, forKey: .roomId)
            try c.encode(memberId, forKey: .memberId)
            try c.encodeIfPresent(handle, forKey: .handle)
            try c.encodeIfPresent(reason, forKey: .reason)
            try c.encodeIfPresent(ts, forKey: .timestamp)
        case .boardPost(let post, let ts):
            try c.encode("board_post", forKey: .type)
            try c.encode(post, forKey: .post)
            try c.encodeIfPresent(ts, forKey: .timestamp)
        case .councilRevealed(let roomId, let blindRoundId, let revealedSeqs, let stage, let ts):
            try c.encode("council_revealed", forKey: .type)
            try c.encode(roomId, forKey: .roomId)
            try c.encode(blindRoundId, forKey: .blindRoundId)
            try c.encode(revealedSeqs, forKey: .revealedSeqs)
            try c.encode(stage, forKey: .councilStage)
            try c.encodeIfPresent(ts, forKey: .timestamp)
        case .goalUpdated(let roomId, let goal, let ts):
            try c.encode("goal_updated", forKey: .type)
            try c.encode(roomId, forKey: .roomId)
            try c.encode(goal, forKey: .goal)
            try c.encodeIfPresent(ts, forKey: .timestamp)
        case .taskUpdated(let roomId, let task, let revision, let ts):
            try c.encode("task_updated", forKey: .type)
            try c.encode(roomId, forKey: .roomId)
            try c.encode(task, forKey: .task)
            try c.encode(revision, forKey: .revision)
            try c.encodeIfPresent(ts, forKey: .timestamp)
        case .stallNudge(let roomId, let targetHandle, let cause, let citedSeqs, let message, let nudgeCount, let escalatedToOwner, let ts):
            try c.encode("stall_nudge", forKey: .type)
            try c.encode(roomId, forKey: .roomId)
            try c.encode(targetHandle, forKey: .targetHandle)
            try c.encode(cause, forKey: .cause)
            try c.encode(citedSeqs, forKey: .citedSeqs)
            try c.encode(message, forKey: .message)
            try c.encode(nudgeCount, forKey: .nudgeCount)
            try c.encode(escalatedToOwner, forKey: .escalatedToOwner)
            try c.encodeIfPresent(ts, forKey: .timestamp)
        case .roomClosed(let roomId, let status, let reason, let ts):
            try c.encode("room_closed", forKey: .type)
            try c.encode(roomId, forKey: .roomId)
            try c.encode(status, forKey: .status)
            try c.encodeIfPresent(reason, forKey: .reason)
            try c.encodeIfPresent(ts, forKey: .timestamp)
        case .unknown(let type):
            try c.encode(type, forKey: .type)
        }
    }

    public var eventRoomId: String? {
        switch self {
        case .roomState(let room, _, _): return room.id
        case .memberUpsert(let member, _): return member.roomId
        case .memberRemoved(let roomId, _, _, _, _): return roomId
        case .boardPost(let post, _): return post.roomId
        case .councilRevealed(let roomId, _, _, _, _): return roomId
        case .goalUpdated(let roomId, _, _): return roomId
        case .taskUpdated(let roomId, _, _, _): return roomId
        case .stallNudge(let roomId, _, _, _, _, _, _, _): return roomId
        case .roomClosed(let roomId, _, _, _): return roomId
        case .unknown: return nil
        }
    }
}

/// Wire envelope delivered over `/ws/ui` durable events when `kind == "collab_room_event"`.
public struct CollabRoomWsNotification: Codable, Sendable, Equatable, Hashable {
    public let roomId: String
    public let event: CollabRoomEvent
    public let createdAt: Int64

    public init(roomId: String, event: CollabRoomEvent, createdAt: Int64 = 0) {
        self.roomId = roomId
        self.event = event
        self.createdAt = createdAt
    }
}

// MARK: - Request DTOs

public struct CollabGoalPatchInput: Codable, Sendable, Equatable, Hashable {
    public let title: String?
    public let objective: String?
    public let acceptanceCriteria: [String]?

    public init(
        title: String? = nil,
        objective: String? = nil,
        acceptanceCriteria: [String]? = nil
    ) {
        self.title = title
        self.objective = objective
        self.acceptanceCriteria = acceptanceCriteria
    }
}

public struct CollabRoomConfigPatchInput: Codable, Sendable, Equatable, Hashable {
    public let maxAutoHops: Int?
    public let maxBotTurnsSinceOwner: Int?
    public let stallThresholdMs: Int64?
    public let maxStallNudges: Int?
    public let maxHeldRetries: Int?
    public let dedupLcsRatio: Double?
    public let dedupMinChars: Int?
    public let spokenYieldMinMs: Int?
    public let spokenYieldMaxMs: Int?
    public let tokenBudget: Int?
    public let costBudgetUsd: Double?

    public init(
        maxAutoHops: Int? = nil,
        maxBotTurnsSinceOwner: Int? = nil,
        stallThresholdMs: Int64? = nil,
        maxStallNudges: Int? = nil,
        maxHeldRetries: Int? = nil,
        dedupLcsRatio: Double? = nil,
        dedupMinChars: Int? = nil,
        spokenYieldMinMs: Int? = nil,
        spokenYieldMaxMs: Int? = nil,
        tokenBudget: Int? = nil,
        costBudgetUsd: Double? = nil
    ) {
        self.maxAutoHops = maxAutoHops
        self.maxBotTurnsSinceOwner = maxBotTurnsSinceOwner
        self.stallThresholdMs = stallThresholdMs
        self.maxStallNudges = maxStallNudges
        self.maxHeldRetries = maxHeldRetries
        self.dedupLcsRatio = dedupLcsRatio
        self.dedupMinChars = dedupMinChars
        self.spokenYieldMinMs = spokenYieldMinMs
        self.spokenYieldMaxMs = spokenYieldMaxMs
        self.tokenBudget = tokenBudget
        self.costBudgetUsd = costBudgetUsd
    }
}

public struct AddCollabMemberInput: Codable, Sendable, Equatable, Hashable {
    public let memberId: String?
    public let handle: String
    public let displayName: String?
    public let role: CollabMemberRole?
    public let runtimeKind: CollabMemberRuntime?
    public let botId: String?
    public let nodeId: String?
    public let peerId: String?
    public let privateSessionId: String?
    public let provider: String?
    public let model: String?
    public let effort: String?
    public let workspaceMode: CollabWorkspaceMode?
    public let worktreeBranch: String?
    public let channels: [String]?
    public let state: CollabMemberState?

    public init(
        memberId: String? = nil,
        handle: String,
        displayName: String? = nil,
        role: CollabMemberRole? = nil,
        runtimeKind: CollabMemberRuntime? = nil,
        botId: String? = nil,
        nodeId: String? = nil,
        peerId: String? = nil,
        privateSessionId: String? = nil,
        provider: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        workspaceMode: CollabWorkspaceMode? = nil,
        worktreeBranch: String? = nil,
        channels: [String]? = nil,
        state: CollabMemberState? = nil
    ) {
        self.memberId = memberId
        self.handle = handle
        self.displayName = displayName
        self.role = role
        self.runtimeKind = runtimeKind
        self.botId = botId
        self.nodeId = nodeId
        self.peerId = peerId
        self.privateSessionId = privateSessionId
        self.provider = provider
        self.model = model
        self.effort = effort
        self.workspaceMode = workspaceMode
        self.worktreeBranch = worktreeBranch
        self.channels = channels
        self.state = state
    }
}

public struct CreateCollabRoomInput: Codable, Sendable, Equatable, Hashable {
    public let id: String?
    public let kind: CollabRoomKind
    public let title: String
    public let floorPolicy: CollabFloorPolicy?
    public let workstreamId: String?
    public let projectId: String?
    public let parentSessionId: String?
    public let goal: CollabGoalPatchInput?
    public let config: CollabRoomConfigPatchInput?
    public let members: [AddCollabMemberInput]?

    public init(
        id: String? = nil,
        kind: CollabRoomKind,
        title: String,
        floorPolicy: CollabFloorPolicy? = nil,
        workstreamId: String? = nil,
        projectId: String? = nil,
        parentSessionId: String? = nil,
        goal: CollabGoalPatchInput? = nil,
        config: CollabRoomConfigPatchInput? = nil,
        members: [AddCollabMemberInput]? = nil
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.floorPolicy = floorPolicy
        self.workstreamId = workstreamId
        self.projectId = projectId
        self.parentSessionId = parentSessionId
        self.goal = goal
        self.config = config
        self.members = members
    }
}

public struct UpdateCollabRoomInput: Codable, Sendable, Equatable, Hashable {
    public let title: String?
    public let floorPolicy: CollabFloorPolicy?
    public let status: CollabRoomStatus?
    public let workstreamId: String?
    public let projectId: String?
    public let config: CollabRoomConfigPatchInput?

    public init(
        title: String? = nil,
        floorPolicy: CollabFloorPolicy? = nil,
        status: CollabRoomStatus? = nil,
        workstreamId: String? = nil,
        projectId: String? = nil,
        config: CollabRoomConfigPatchInput? = nil
    ) {
        self.title = title
        self.floorPolicy = floorPolicy
        self.status = status
        self.workstreamId = workstreamId
        self.projectId = projectId
        self.config = config
    }
}

public struct PostCollabBoardInput: Codable, Sendable, Equatable, Hashable {
    public let channel: String?
    public let authorId: String?
    public let kind: CollabBoardPostKind?
    public let content: String
    public let mentions: [String]?
    public let blindRoundId: String?
    public let seenSeq: Int?
    public let heldRetryCount: Int?
    public let privateTraceRef: CollabPrivateTraceRef?
    public let wake: Bool?

    public init(
        channel: String? = nil,
        authorId: String? = nil,
        kind: CollabBoardPostKind? = nil,
        content: String,
        mentions: [String]? = nil,
        blindRoundId: String? = nil,
        seenSeq: Int? = nil,
        heldRetryCount: Int? = nil,
        privateTraceRef: CollabPrivateTraceRef? = nil,
        wake: Bool? = nil
    ) {
        self.channel = channel
        self.authorId = authorId
        self.kind = kind
        self.content = content
        self.mentions = mentions
        self.blindRoundId = blindRoundId
        self.seenSeq = seenSeq
        self.heldRetryCount = heldRetryCount
        self.privateTraceRef = privateTraceRef
        self.wake = wake
    }
}

public enum AdvanceCouncilInput: Codable, Sendable, Equatable, Hashable {
    case startBlind(roundId: String? = nil, participantHandles: [String]? = nil, prompt: String? = nil, wake: Bool? = nil)
    case reveal(roundId: String? = nil, wake: Bool? = nil)
    case startSynthesis(chairHandle: String? = nil, wake: Bool? = nil)
    case decide(summary: String? = nil, decidedBy: String? = nil)
    case reset

    private enum CodingKeys: String, CodingKey {
        case action, roundId, participantHandles, prompt, chairHandle, summary, decidedBy, wake
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let action = try c.decode(String.self, forKey: .action)
        switch action {
        case "start_blind":
            self = .startBlind(
                roundId: try? c.decodeIfPresent(String.self, forKey: .roundId),
                participantHandles: try? c.decodeIfPresent([String].self, forKey: .participantHandles),
                prompt: try? c.decodeIfPresent(String.self, forKey: .prompt),
                wake: try? c.decodeIfPresent(Bool.self, forKey: .wake)
            )
        case "reveal":
            self = .reveal(
                roundId: try? c.decodeIfPresent(String.self, forKey: .roundId),
                wake: try? c.decodeIfPresent(Bool.self, forKey: .wake)
            )
        case "start_synthesis":
            self = .startSynthesis(
                chairHandle: try? c.decodeIfPresent(String.self, forKey: .chairHandle),
                wake: try? c.decodeIfPresent(Bool.self, forKey: .wake)
            )
        case "decide":
            self = .decide(
                summary: try? c.decodeIfPresent(String.self, forKey: .summary),
                decidedBy: try? c.decodeIfPresent(String.self, forKey: .decidedBy)
            )
        default:
            self = .reset
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .startBlind(let roundId, let participantHandles, let prompt, let wake):
            try c.encode("start_blind", forKey: .action)
            try c.encodeIfPresent(roundId, forKey: .roundId)
            try c.encodeIfPresent(participantHandles, forKey: .participantHandles)
            try c.encodeIfPresent(prompt, forKey: .prompt)
            try c.encodeIfPresent(wake, forKey: .wake)
        case .reveal(let roundId, let wake):
            try c.encode("reveal", forKey: .action)
            try c.encodeIfPresent(roundId, forKey: .roundId)
            try c.encodeIfPresent(wake, forKey: .wake)
        case .startSynthesis(let chairHandle, let wake):
            try c.encode("start_synthesis", forKey: .action)
            try c.encodeIfPresent(chairHandle, forKey: .chairHandle)
            try c.encodeIfPresent(wake, forKey: .wake)
        case .decide(let summary, let decidedBy):
            try c.encode("decide", forKey: .action)
            try c.encodeIfPresent(summary, forKey: .summary)
            try c.encodeIfPresent(decidedBy, forKey: .decidedBy)
        case .reset:
            try c.encode("reset", forKey: .action)
        }
    }
}

public struct AppendCollabDecisionInput: Codable, Sendable, Equatable, Hashable {
    public let id: String?
    public let summary: String
    public let decidedBy: String
    public let atSeq: Int?

    public init(id: String? = nil, summary: String, decidedBy: String, atSeq: Int? = nil) {
        self.id = id
        self.summary = summary
        self.decidedBy = decidedBy
        self.atSeq = atSeq
    }
}

public struct UpsertCollabOpenQuestionInput: Codable, Sendable, Equatable, Hashable {
    public let id: String
    public let question: String
    public let raisedBy: String
    public let resolved: Bool
    public let resolvedAtSeq: Int?

    public init(
        id: String,
        question: String,
        raisedBy: String,
        resolved: Bool = false,
        resolvedAtSeq: Int? = nil
    ) {
        self.id = id
        self.question = question
        self.raisedBy = raisedBy
        self.resolved = resolved
        self.resolvedAtSeq = resolvedAtSeq
    }
}

public struct UpdateCollabGoalInput: Codable, Sendable, Equatable, Hashable {
    public let title: String?
    public let objective: String?
    public let acceptanceCriteria: [String]?
    public let appendDecision: AppendCollabDecisionInput?
    public let upsertOpenQuestion: UpsertCollabOpenQuestionInput?
    public let resolveOpenQuestionId: String?
    public let expectedRevision: Int?

    public init(
        title: String? = nil,
        objective: String? = nil,
        acceptanceCriteria: [String]? = nil,
        appendDecision: AppendCollabDecisionInput? = nil,
        upsertOpenQuestion: UpsertCollabOpenQuestionInput? = nil,
        resolveOpenQuestionId: String? = nil,
        expectedRevision: Int? = nil
    ) {
        self.title = title
        self.objective = objective
        self.acceptanceCriteria = acceptanceCriteria
        self.appendDecision = appendDecision
        self.upsertOpenQuestion = upsertOpenQuestion
        self.resolveOpenQuestionId = resolveOpenQuestionId
        self.expectedRevision = expectedRevision
    }
}

public struct UpsertCollabTaskInput: Codable, Sendable, Equatable, Hashable {
    public let taskId: String
    public let title: String
    public let assigneeHandle: String?
    public let dependsOn: [String]
    public let status: CollabTaskStatus
    public let executionRef: CollabTaskExecutionRef?
    public let verifyCommand: String?
    public let verifyPassed: Bool?
    public let summary: String?

    public init(
        taskId: String,
        title: String,
        assigneeHandle: String? = nil,
        dependsOn: [String] = [],
        status: CollabTaskStatus = .todo,
        executionRef: CollabTaskExecutionRef? = nil,
        verifyCommand: String? = nil,
        verifyPassed: Bool? = nil,
        summary: String? = nil
    ) {
        self.taskId = taskId
        self.title = title
        self.assigneeHandle = assigneeHandle
        self.dependsOn = dependsOn
        self.status = status
        self.executionRef = executionRef
        self.verifyCommand = verifyCommand
        self.verifyPassed = verifyPassed
        self.summary = summary
    }
}

public struct PromoteSessionToRoomInput: Codable, Sendable, Equatable, Hashable {
    public let kind: CollabRoomKind?
    public let title: String?
    public let floorPolicy: CollabFloorPolicy?
    public let workstreamId: String?
    public let projectId: String?
    public let bots: [String]?
    public let members: [AddCollabMemberInput]?
    public let briefNote: String?
    public let objective: String?
    public let goal: CollabGoalPatchInput?
    public let config: CollabRoomConfigPatchInput?

    public init(
        kind: CollabRoomKind? = nil,
        title: String? = nil,
        floorPolicy: CollabFloorPolicy? = nil,
        workstreamId: String? = nil,
        projectId: String? = nil,
        bots: [String]? = nil,
        members: [AddCollabMemberInput]? = nil,
        briefNote: String? = nil,
        objective: String? = nil,
        goal: CollabGoalPatchInput? = nil,
        config: CollabRoomConfigPatchInput? = nil
    ) {
        self.kind = kind
        self.title = title
        self.floorPolicy = floorPolicy
        self.workstreamId = workstreamId
        self.projectId = projectId
        self.bots = bots
        self.members = members
        self.briefNote = briefNote
        self.objective = objective
        self.goal = goal
        self.config = config
    }
}

public struct PromoteRaceToCouncilInput: Codable, Sendable, Equatable, Hashable {
    public let title: String?
    public let chairHandle: String?
    public let includeDiffs: Bool?
    public let autoWakeCritique: Bool?
    public let config: CollabRoomConfigPatchInput?

    public init(
        title: String? = nil,
        chairHandle: String? = nil,
        includeDiffs: Bool? = nil,
        autoWakeCritique: Bool? = nil,
        config: CollabRoomConfigPatchInput? = nil
    ) {
        self.title = title
        self.chairHandle = chairHandle
        self.includeDiffs = includeDiffs
        self.autoWakeCritique = autoWakeCritique
        self.config = config
    }
}

// MARK: - Response DTOs

public struct CollabRoomsListResponse: Codable, Sendable, Equatable {
    public let rooms: [CollabRoomSummary]

    public init(rooms: [CollabRoomSummary] = []) {
        self.rooms = rooms
    }
}

public struct CreateCollabRoomResponse: Codable, Sendable, Equatable {
    public let room: CollabRoomRecord
    public let members: [CollabMemberRecord]

    public init(room: CollabRoomRecord, members: [CollabMemberRecord] = []) {
        self.room = room
        self.members = members
    }
}

public struct CollabRoomDetailResponse: Codable, Sendable, Equatable {
    public var room: CollabRoomRecord
    public var members: [CollabMemberRecord]
    public var posts: [CollabBoardPost]
    public var tasks: [CollabTaskNode]
    public var usageTotals: CollabRoomUsageTotals

    public init(
        room: CollabRoomRecord,
        members: [CollabMemberRecord] = [],
        posts: [CollabBoardPost] = [],
        tasks: [CollabTaskNode] = [],
        usageTotals: CollabRoomUsageTotals = CollabRoomUsageTotals()
    ) {
        self.room = room
        self.members = members
        self.posts = posts
        self.tasks = tasks
        self.usageTotals = usageTotals
    }

    private enum CodingKeys: String, CodingKey {
        case room, members, posts, tasks, usageTotals
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.room = try c.decode(CollabRoomRecord.self, forKey: .room)
        self.members = (try? c.decodeIfPresent([CollabMemberRecord].self, forKey: .members)) ?? []
        self.posts = (try? c.decodeIfPresent([CollabBoardPost].self, forKey: .posts)) ?? []
        self.tasks = (try? c.decodeIfPresent([CollabTaskNode].self, forKey: .tasks)) ?? self.room.goal.tasks
        self.usageTotals = (try? c.decodeIfPresent(CollabRoomUsageTotals.self, forKey: .usageTotals))
            ?? CollabRoomUsageTotals()
    }
}

public struct CollabRoomMutationResponse: Codable, Sendable, Equatable {
    public let room: CollabRoomRecord

    public init(room: CollabRoomRecord) {
        self.room = room
    }
}

public struct CollabMemberMutationResponse: Codable, Sendable, Equatable {
    public let member: CollabMemberRecord

    public init(member: CollabMemberRecord) {
        self.member = member
    }
}

public struct RemoveCollabMemberResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let removed: CollabMemberRecord

    public init(ok: Bool = true, removed: CollabMemberRecord) {
        self.ok = ok
        self.removed = removed
    }
}

public struct CollabPostsListResponse: Codable, Sendable, Equatable {
    public let posts: [CollabBoardPost]

    public init(posts: [CollabBoardPost] = []) {
        self.posts = posts
    }
}

public struct CollabCommitGateResult: Codable, Sendable, Equatable, Hashable {
    public let outcome: String
    public let reason: String?
    public let retryCount: Int?
    public let duplicateOfSeq: Int?
    public let lcsLength: Int?
    public let lcsRatio: Double?
    public let missedPosts: [CollabBoardPost]?

    public init(
        outcome: String,
        reason: String? = nil,
        retryCount: Int? = nil,
        duplicateOfSeq: Int? = nil,
        lcsLength: Int? = nil,
        lcsRatio: Double? = nil,
        missedPosts: [CollabBoardPost]? = nil
    ) {
        self.outcome = outcome
        self.reason = reason
        self.retryCount = retryCount
        self.duplicateOfSeq = duplicateOfSeq
        self.lcsLength = lcsLength
        self.lcsRatio = lcsRatio
        self.missedPosts = missedPosts
    }
}

public struct PostCollabBoardResponse: Codable, Sendable, Equatable {
    public let accepted: Bool
    public let post: CollabBoardPost?
    public let wakeTargetHandles: [String]
    public let commitGate: CollabCommitGateResult?
    public let blockedByCircuitBreaker: String?
    public let room: CollabRoomRecord

    public init(
        accepted: Bool,
        post: CollabBoardPost? = nil,
        wakeTargetHandles: [String] = [],
        commitGate: CollabCommitGateResult? = nil,
        blockedByCircuitBreaker: String? = nil,
        room: CollabRoomRecord
    ) {
        self.accepted = accepted
        self.post = post
        self.wakeTargetHandles = wakeTargetHandles
        self.commitGate = commitGate
        self.blockedByCircuitBreaker = blockedByCircuitBreaker
        self.room = room
    }

    private enum CodingKeys: String, CodingKey {
        case accepted, post, wakeTargetHandles, commitGate, blockedByCircuitBreaker, room
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.accepted = (try? c.decodeIfPresent(Bool.self, forKey: .accepted)) ?? true
        self.post = try? c.decodeIfPresent(CollabBoardPost.self, forKey: .post)
        self.wakeTargetHandles = (try? c.decodeIfPresent([String].self, forKey: .wakeTargetHandles)) ?? []
        self.commitGate = try? c.decodeIfPresent(CollabCommitGateResult.self, forKey: .commitGate)
        self.blockedByCircuitBreaker = try? c.decodeIfPresent(String.self, forKey: .blockedByCircuitBreaker)
        self.room = try c.decode(CollabRoomRecord.self, forKey: .room)
    }
}

public struct AdvanceCouncilResponse: Codable, Sendable, Equatable {
    public let room: CollabRoomRecord
    public let councilStage: CollabCouncilStage
    public let wakeTargetHandles: [String]
    public let revealedSeqs: [Int]?
    public let instruction: String?

    public init(
        room: CollabRoomRecord,
        councilStage: CollabCouncilStage,
        wakeTargetHandles: [String] = [],
        revealedSeqs: [Int]? = nil,
        instruction: String? = nil
    ) {
        self.room = room
        self.councilStage = councilStage
        self.wakeTargetHandles = wakeTargetHandles
        self.revealedSeqs = revealedSeqs
        self.instruction = instruction
    }

    private enum CodingKeys: String, CodingKey {
        case room, councilStage, wakeTargetHandles, revealedSeqs, instruction
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.room = try c.decode(CollabRoomRecord.self, forKey: .room)
        self.councilStage = (try? c.decode(CollabCouncilStage.self, forKey: .councilStage)) ?? self.room.councilStage
        self.wakeTargetHandles = (try? c.decodeIfPresent([String].self, forKey: .wakeTargetHandles)) ?? []
        self.revealedSeqs = try? c.decodeIfPresent([Int].self, forKey: .revealedSeqs)
        self.instruction = try? c.decodeIfPresent(String.self, forKey: .instruction)
    }
}

public struct UpdateCollabGoalResponse: Codable, Sendable, Equatable {
    public let room: CollabRoomRecord
    public let goal: CollabGoalBlackboard

    public init(room: CollabRoomRecord, goal: CollabGoalBlackboard) {
        self.room = room
        self.goal = goal
    }
}

public struct UpsertCollabTaskResponse: Codable, Sendable, Equatable {
    public let room: CollabRoomRecord
    public let task: CollabTaskNode
    public let readyTasks: [CollabTaskNode]
    public let transitionedToReview: Bool

    public init(
        room: CollabRoomRecord,
        task: CollabTaskNode,
        readyTasks: [CollabTaskNode] = [],
        transitionedToReview: Bool = false
    ) {
        self.room = room
        self.task = task
        self.readyTasks = readyTasks
        self.transitionedToReview = transitionedToReview
    }

    private enum CodingKeys: String, CodingKey {
        case room, task, readyTasks, transitionedToReview
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.room = try c.decode(CollabRoomRecord.self, forKey: .room)
        self.task = try c.decode(CollabTaskNode.self, forKey: .task)
        self.readyTasks = (try? c.decodeIfPresent([CollabTaskNode].self, forKey: .readyTasks)) ?? []
        self.transitionedToReview = (try? c.decodeIfPresent(Bool.self, forKey: .transitionedToReview)) ?? false
    }
}

public struct DispatchedRoomTaskSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { taskId }

    public let taskId: String
    public let title: String
    public let assigneeHandle: String
    public let sessionId: String
    public let runId: String
    public let worktreeBranch: String?

    public init(
        taskId: String,
        title: String,
        assigneeHandle: String,
        sessionId: String,
        runId: String,
        worktreeBranch: String? = nil
    ) {
        self.taskId = taskId
        self.title = title
        self.assigneeHandle = assigneeHandle
        self.sessionId = sessionId
        self.runId = runId
        self.worktreeBranch = worktreeBranch
    }
}

public struct SkippedRoomTaskSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { taskId }

    public let taskId: String
    public let reason: String

    public init(taskId: String, reason: String) {
        self.taskId = taskId
        self.reason = reason
    }
}

public struct DispatchCollabTasksResponse: Codable, Sendable, Equatable {
    public let room: CollabRoomRecord
    public let dispatched: [DispatchedRoomTaskSummary]
    public let skipped: [SkippedRoomTaskSummary]

    public init(
        room: CollabRoomRecord,
        dispatched: [DispatchedRoomTaskSummary] = [],
        skipped: [SkippedRoomTaskSummary] = []
    ) {
        self.room = room
        self.dispatched = dispatched
        self.skipped = skipped
    }

    private enum CodingKeys: String, CodingKey {
        case room, dispatched, skipped
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.room = try c.decode(CollabRoomRecord.self, forKey: .room)
        self.dispatched = (try? c.decodeIfPresent([DispatchedRoomTaskSummary].self, forKey: .dispatched)) ?? []
        self.skipped = (try? c.decodeIfPresent([SkippedRoomTaskSummary].self, forKey: .skipped)) ?? []
    }
}

public struct PromoteSessionToRoomResponse: Codable, Sendable, Equatable {
    public let room: CollabRoomRecord
    public let members: [CollabMemberRecord]
    public let sourceSessionId: String
    public let briefPost: CollabBoardPost

    public init(
        room: CollabRoomRecord,
        members: [CollabMemberRecord],
        sourceSessionId: String,
        briefPost: CollabBoardPost
    ) {
        self.room = room
        self.members = members
        self.sourceSessionId = sourceSessionId
        self.briefPost = briefPost
    }
}

public struct PromoteRaceToCouncilResponse: Codable, Sendable, Equatable {
    public let room: CollabRoomRecord
    public let members: [CollabMemberRecord]
    public let seededPosts: [CollabBoardPost]
    public let raceId: String

    public init(
        room: CollabRoomRecord,
        members: [CollabMemberRecord],
        seededPosts: [CollabBoardPost] = [],
        raceId: String
    ) {
        self.room = room
        self.members = members
        self.seededPosts = seededPosts
        self.raceId = raceId
    }
}

// MARK: - Handle & Mention Helpers

public enum CollabMentionHelper {
    /// Normalizes a bot slug/name or model suffix into a valid CollabRoom handle (`^[a-z0-9][a-z0-9_-]{0,31}$`).
    public static func sanitizeHandle(_ raw: String, fallback: String = "member") -> String {
        let lowered = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var out = ""
        var prevDash = false
        for scalar in lowered.unicodeScalars {
            let isAlnum = (scalar.value >= 97 && scalar.value <= 122) || (scalar.value >= 48 && scalar.value <= 57)
            let isAllowedPunct = scalar == "_" || scalar == "-"
            if isAlnum || isAllowedPunct {
                out.unicodeScalars.append(scalar)
                prevDash = false
            } else if !prevDash && !out.isEmpty {
                out.append("-")
                prevDash = true
            }
        }
        while let first = out.unicodeScalars.first,
              !((first.value >= 97 && first.value <= 122) || (first.value >= 48 && first.value <= 57)) {
            out.unicodeScalars.removeFirst()
        }
        while out.hasSuffix("-") {
            out.removeLast()
        }
        if out.count > 32 {
            out = String(out.prefix(32))
        }
        return out.isEmpty ? fallback : out
    }

    /// Allocates a unique handle against `used` (case-insensitive) and inserts it into `used`.
    public static func allocateUniqueHandle(_ base: String, used: inout Set<String>, fallback: String = "member") -> String {
        let clean = sanitizeHandle(base, fallback: fallback)
        if used.insert(clean).inserted {
            return clean
        }
        for idx in 2..<1000 {
            let suffix = "_\(idx)"
            let prefixLen = max(1, 32 - suffix.count)
            let candidate = "\(String(clean.prefix(prefixLen)))\(suffix)"
            if used.insert(candidate).inserted {
                return candidate
            }
        }
        let unique = "m_\(UUID().uuidString.prefix(8).lowercased())"
        used.insert(unique)
        return unique
    }

    /// Extracts deduplicated lowercase `@handle` mentions from board post content.
    public static func extractMentions(from content: String) -> [String] {
        guard let regex = try? NSRegularExpression(
            pattern: #"(?:^|[^A-Za-z0-9_])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})"#,
            options: []
        ) else {
            return []
        }
        let nsRange = NSRange(content.startIndex..<content.endIndex, in: content)
        let matches = regex.matches(in: content, options: [], range: nsRange)
        var seen = Set<String>()
        var result: [String] = []
        for m in matches {
            guard m.numberOfRanges >= 2, let range = Range(m.range(at: 1), in: content) else { continue }
            let handle = String(content[range]).lowercased()
            if seen.insert(handle).inserted {
                result.append(handle)
            }
        }
        return result
    }
}
