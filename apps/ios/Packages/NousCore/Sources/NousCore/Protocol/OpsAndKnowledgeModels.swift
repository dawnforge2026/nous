import Foundation

// MARK: - Observatory Overview Models

public enum ObservatoryRange: Codable, Sendable, Equatable, Hashable, Identifiable {
    case h24
    case d7
    case d30
    case unknown(String)

    public static let pickerOptions: [ObservatoryRange] = [.h24, .d7]

    public var rawValue: String {
        switch self {
        case .h24: return "24h"
        case .d7: return "7d"
        case .d30: return "30d"
        case .unknown(let raw): return raw
        }
    }

    public var id: String { rawValue }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "24h": self = .h24
        case "7d": self = .d7
        case "30d": self = .d30
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "24h"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public struct ObservatoryQueryFilter: Codable, Sendable, Equatable {
    public let range: ObservatoryRange?
    public let rangeHours: Double?
    public let botId: String?

    public init(range: ObservatoryRange? = nil, rangeHours: Double? = nil, botId: String? = nil) {
        self.range = range
        self.rangeHours = rangeHours
        self.botId = botId
    }
}

public struct ObservatoryTokensSummary: Codable, Sendable, Equatable {
    public let totalInput: Int
    public let totalCached: Int
    public let totalOutput: Int
    public let cacheHitRatio: Double
    public let uncachedInput: Int?
    public let weightedCostUnits: Int?
    public let estimatedCostUsd: Double?

    public init(
        totalInput: Int = 0,
        totalCached: Int = 0,
        totalOutput: Int = 0,
        cacheHitRatio: Double = 0,
        uncachedInput: Int? = nil,
        weightedCostUnits: Int? = nil,
        estimatedCostUsd: Double? = nil
    ) {
        self.totalInput = totalInput
        self.totalCached = totalCached
        self.totalOutput = totalOutput
        self.cacheHitRatio = cacheHitRatio
        self.uncachedInput = uncachedInput
        self.weightedCostUnits = weightedCostUnits
        self.estimatedCostUsd = estimatedCostUsd
    }

    private enum CodingKeys: String, CodingKey {
        case totalInput, totalCached, totalOutput, cacheHitRatio, uncachedInput, weightedCostUnits, estimatedCostUsd
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.totalInput = (try? c.decode(Int.self, forKey: .totalInput)) ?? 0
        self.totalCached = (try? c.decode(Int.self, forKey: .totalCached)) ?? 0
        self.totalOutput = (try? c.decode(Int.self, forKey: .totalOutput)) ?? 0
        self.cacheHitRatio = (try? c.decode(Double.self, forKey: .cacheHitRatio)) ?? 0
        self.uncachedInput = try? c.decodeIfPresent(Int.self, forKey: .uncachedInput)
        self.weightedCostUnits = try? c.decodeIfPresent(Int.self, forKey: .weightedCostUnits)
        self.estimatedCostUsd = try? c.decodeIfPresent(Double.self, forKey: .estimatedCostUsd)
    }

    /// Combined input + output tokens (Hub's `totalInput` is gross input including cached tokens).
    public var totalTokens: Int {
        max(0, totalInput) + max(0, totalOutput)
    }

    /// Cache hit percentage clamped to `0...100`.
    public var cacheHitPercent: Int {
        let ratio = cacheHitRatio.isFinite ? min(max(cacheHitRatio, 0), 1) : 0
        return Int((ratio * 100).rounded())
    }
}

public struct ObservatoryStatusCounts: Codable, Sendable, Equatable {
    public let total: Int
    public let byStatus: [String: Int]

    public init(total: Int = 0, byStatus: [String: Int] = [:]) {
        self.total = total
        self.byStatus = byStatus
    }

    private enum CodingKeys: String, CodingKey {
        case total, byStatus
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.total = (try? c.decode(Int.self, forKey: .total)) ?? 0
        self.byStatus = (try? c.decode([String: Int].self, forKey: .byStatus)) ?? [:]
    }
}

public struct ObservatoryJobCounts: Codable, Sendable, Equatable {
    public let total: Int
    public let byState: [String: Int]

    public init(total: Int = 0, byState: [String: Int] = [:]) {
        self.total = total
        self.byState = byState
    }

    private enum CodingKeys: String, CodingKey {
        case total, byState
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.total = (try? c.decode(Int.self, forKey: .total)) ?? 0
        self.byState = (try? c.decode([String: Int].self, forKey: .byState)) ?? [:]
    }
}

public struct ObservatoryBotUsageSummary: Codable, Sendable, Equatable, Identifiable {
    public var id: String { botId }
    public let botId: String
    public let name: String
    public let slug: String
    public let sessionCount: Int
    public let uncachedInput: Int
    public let cachedInput: Int
    public let output: Int
    public let grossInput: Int
    public let cacheHitRatio: Double
    public let estimatedCostUsd: Double?

    public init(
        botId: String,
        name: String,
        slug: String = "",
        sessionCount: Int = 0,
        uncachedInput: Int = 0,
        cachedInput: Int = 0,
        output: Int = 0,
        grossInput: Int = 0,
        cacheHitRatio: Double = 0,
        estimatedCostUsd: Double? = nil
    ) {
        self.botId = botId
        self.name = name
        self.slug = slug
        self.sessionCount = sessionCount
        self.uncachedInput = uncachedInput
        self.cachedInput = cachedInput
        self.output = output
        self.grossInput = grossInput
        self.cacheHitRatio = cacheHitRatio
        self.estimatedCostUsd = estimatedCostUsd
    }

    private enum CodingKeys: String, CodingKey {
        case botId, name, slug, sessionCount, uncachedInput, cachedInput, output, grossInput, cacheHitRatio, estimatedCostUsd
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.botId = (try? c.decode(String.self, forKey: .botId)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? self.botId
        self.slug = (try? c.decode(String.self, forKey: .slug)) ?? self.botId
        self.sessionCount = (try? c.decode(Int.self, forKey: .sessionCount)) ?? 0
        self.uncachedInput = (try? c.decode(Int.self, forKey: .uncachedInput)) ?? 0
        self.cachedInput = (try? c.decode(Int.self, forKey: .cachedInput)) ?? 0
        self.output = (try? c.decode(Int.self, forKey: .output)) ?? 0
        self.grossInput = (try? c.decode(Int.self, forKey: .grossInput)) ?? (self.uncachedInput + self.cachedInput)
        self.cacheHitRatio = (try? c.decode(Double.self, forKey: .cacheHitRatio)) ?? 0
        self.estimatedCostUsd = try? c.decodeIfPresent(Double.self, forKey: .estimatedCostUsd)
    }
}

public struct ObservatoryOverview: Codable, Sendable, Equatable {
    public let generatedAt: Int64
    public let filters: ObservatoryQueryFilter?
    public let tokens: ObservatoryTokensSummary
    public let sessions: ObservatoryStatusCounts
    public let jobs: ObservatoryJobCounts
    public let byBot: [ObservatoryBotUsageSummary]

    public init(
        generatedAt: Int64 = 0,
        filters: ObservatoryQueryFilter? = nil,
        tokens: ObservatoryTokensSummary = ObservatoryTokensSummary(),
        sessions: ObservatoryStatusCounts = ObservatoryStatusCounts(),
        jobs: ObservatoryJobCounts = ObservatoryJobCounts(),
        byBot: [ObservatoryBotUsageSummary] = []
    ) {
        self.generatedAt = generatedAt
        self.filters = filters
        self.tokens = tokens
        self.sessions = sessions
        self.jobs = jobs
        self.byBot = byBot
    }

    private enum CodingKeys: String, CodingKey {
        case generatedAt, filters, range, tokens, sessions, jobs, byBot
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.generatedAt = (try? c.decode(Int64.self, forKey: .generatedAt)) ?? 0
        if let decodedFilters = try? c.decodeIfPresent(ObservatoryQueryFilter.self, forKey: .filters) {
            self.filters = decodedFilters
        } else if let topRange = try? c.decodeIfPresent(ObservatoryRange.self, forKey: .range) {
            self.filters = ObservatoryQueryFilter(range: topRange)
        } else {
            self.filters = nil
        }
        self.tokens = (try? c.decode(ObservatoryTokensSummary.self, forKey: .tokens)) ?? ObservatoryTokensSummary()
        self.sessions = (try? c.decode(ObservatoryStatusCounts.self, forKey: .sessions)) ?? ObservatoryStatusCounts()
        self.jobs = (try? c.decode(ObservatoryJobCounts.self, forKey: .jobs)) ?? ObservatoryJobCounts()
        self.byBot = (try? c.decode([ObservatoryBotUsageSummary].self, forKey: .byBot)) ?? []
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(generatedAt, forKey: .generatedAt)
        try c.encodeIfPresent(filters, forKey: .filters)
        try c.encode(tokens, forKey: .tokens)
        try c.encode(sessions, forKey: .sessions)
        try c.encode(jobs, forKey: .jobs)
        try c.encode(byBot, forKey: .byBot)
    }

    public var activeTurnsCount: Int {
        let jobActive = (jobs.byState["running"] ?? 0) + (jobs.byState["inflight"] ?? 0) + (jobs.byState["queued"] ?? 0)
        if jobActive > 0 { return jobActive }
        return sessions.byStatus["running"] ?? 0
    }

    public var failedTurnsCount: Int {
        let jobFailed = (jobs.byState["failed"] ?? 0) + (jobs.byState["error"] ?? 0) + (jobs.byState["dead"] ?? 0)
        if jobFailed > 0 { return jobFailed }
        return sessions.byStatus["error"] ?? 0
    }

    public var formattedEstimatedCost: String {
        guard let cost = tokens.estimatedCostUsd, cost.isFinite else {
            return "—"
        }
        if cost <= 0 { return "$0.00" }
        if cost < 0.01 { return "<$0.01" }
        return String(format: "$%.2f", cost)
    }

    public static func formatCompactTokens(_ count: Int) -> String {
        let clamped = max(0, count)
        if clamped >= 1_000_000 {
            return String(format: "%.1fM", Double(clamped) / 1_000_000.0)
        }
        if clamped >= 1_000 {
            return String(format: "%.1fK", Double(clamped) / 1_000.0)
        }
        return "\(clamped)"
    }
}

// MARK: - Agent Anomaly Models

public enum AgentAnomalySeverity: Codable, Sendable, Equatable, Hashable, Identifiable {
    case info
    case warning
    case critical
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .info: return "info"
        case .warning: return "warning"
        case .critical: return "critical"
        case .unknown(let raw): return raw
        }
    }

    public var id: String { rawValue }

    public var sortRank: Int {
        switch self {
        case .critical: return 0
        case .warning: return 1
        case .info: return 2
        case .unknown: return 3
        }
    }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "info": self = .info
        case "warning", "warn": self = .warning
        case "critical", "error": self = .critical
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "info"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum AgentAnomalyStatus: Codable, Sendable, Equatable, Hashable, Identifiable {
    case open
    case acknowledged
    case resolved
    case dismissed
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .open: return "open"
        case .acknowledged: return "acknowledged"
        case .resolved: return "resolved"
        case .dismissed: return "dismissed"
        case .unknown(let raw): return raw
        }
    }

    public var id: String { rawValue }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "open": self = .open
        case "acknowledged": self = .acknowledged
        case "resolved": self = .resolved
        case "dismissed": self = .dismissed
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "open"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum AgentAnomalyKind: Codable, Sendable, Equatable, Hashable {
    case toolErrorLoop
    case toolThrashing
    case cacheCollapse
    case tokenBurnSpike
    case failoverStorm
    case highRollover
    case longToolRun
    case l2ApprovalWait
    case stalledRun
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .toolErrorLoop: return "TOOL_ERROR_LOOP"
        case .toolThrashing: return "TOOL_THRASHING"
        case .cacheCollapse: return "CACHE_COLLAPSE"
        case .tokenBurnSpike: return "TOKEN_BURN_SPIKE"
        case .failoverStorm: return "FAILOVER_STORM"
        case .highRollover: return "HIGH_ROLLOVER"
        case .longToolRun: return "LONG_TOOL_RUN"
        case .l2ApprovalWait: return "L2_APPROVAL_WAIT"
        case .stalledRun: return "STALLED_RUN"
        case .unknown(let raw): return raw
        }
    }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "TOOL_ERROR_LOOP": self = .toolErrorLoop
        case "TOOL_THRASHING": self = .toolThrashing
        case "CACHE_COLLAPSE": self = .cacheCollapse
        case "TOKEN_BURN_SPIKE": self = .tokenBurnSpike
        case "FAILOVER_STORM": self = .failoverStorm
        case "HIGH_ROLLOVER": self = .highRollover
        case "LONG_TOOL_RUN": self = .longToolRun
        case "L2_APPROVAL_WAIT": self = .l2ApprovalWait
        case "STALLED_RUN": self = .stalledRun
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? ""
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public struct AgentAnomalyRecord: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: AgentAnomalyKind
    public let severity: AgentAnomalySeverity
    public var status: AgentAnomalyStatus
    public let title: String
    public let summary: String
    public let botId: String?
    public let botName: String?
    public let botSlug: String?
    public let sessionId: String?
    public let rootSessionId: String?
    public let sessionTitle: String?
    public let fingerprint: String?
    public let occurrenceCount: Int
    public let firstSeenAt: Int64?
    public let lastSeenAt: Int64?
    public let resolvedAt: Int64?

    public init(
        id: String,
        kind: AgentAnomalyKind,
        severity: AgentAnomalySeverity,
        status: AgentAnomalyStatus = .open,
        title: String,
        summary: String = "",
        botId: String? = nil,
        botName: String? = nil,
        botSlug: String? = nil,
        sessionId: String? = nil,
        rootSessionId: String? = nil,
        sessionTitle: String? = nil,
        fingerprint: String? = nil,
        occurrenceCount: Int = 1,
        firstSeenAt: Int64? = nil,
        lastSeenAt: Int64? = nil,
        resolvedAt: Int64? = nil
    ) {
        self.id = id
        self.kind = kind
        self.severity = severity
        self.status = status
        self.title = title
        self.summary = summary
        self.botId = botId
        self.botName = botName
        self.botSlug = botSlug
        self.sessionId = sessionId
        self.rootSessionId = rootSessionId
        self.sessionTitle = sessionTitle
        self.fingerprint = fingerprint
        self.occurrenceCount = max(1, occurrenceCount)
        self.firstSeenAt = firstSeenAt
        self.lastSeenAt = lastSeenAt
        self.resolvedAt = resolvedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, kind, severity, status, title, summary
        case botId, botName, botSlug, sessionId, rootSessionId, sessionTitle
        case fingerprint, occurrenceCount, firstSeenAt, lastSeenAt, resolvedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
        self.kind = (try? c.decode(AgentAnomalyKind.self, forKey: .kind)) ?? .unknown("UNKNOWN")
        self.severity = (try? c.decode(AgentAnomalySeverity.self, forKey: .severity)) ?? .info
        self.status = (try? c.decode(AgentAnomalyStatus.self, forKey: .status)) ?? .open
        self.title = (try? c.decode(String.self, forKey: .title)) ?? self.kind.rawValue
        self.summary = (try? c.decode(String.self, forKey: .summary)) ?? ""
        self.botId = try? c.decodeIfPresent(String.self, forKey: .botId)
        self.botName = try? c.decodeIfPresent(String.self, forKey: .botName)
        self.botSlug = try? c.decodeIfPresent(String.self, forKey: .botSlug)
        self.sessionId = try? c.decodeIfPresent(String.self, forKey: .sessionId)
        self.rootSessionId = try? c.decodeIfPresent(String.self, forKey: .rootSessionId)
        self.sessionTitle = try? c.decodeIfPresent(String.self, forKey: .sessionTitle)
        self.fingerprint = try? c.decodeIfPresent(String.self, forKey: .fingerprint)
        self.occurrenceCount = max(1, (try? c.decode(Int.self, forKey: .occurrenceCount)) ?? 1)
        self.firstSeenAt = try? c.decodeIfPresent(Int64.self, forKey: .firstSeenAt)
        self.lastSeenAt = try? c.decodeIfPresent(Int64.self, forKey: .lastSeenAt)
        self.resolvedAt = try? c.decodeIfPresent(Int64.self, forKey: .resolvedAt)
    }

    public var navigableSessionId: String? {
        if let sid = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !sid.isEmpty {
            return sid
        }
        if let rsid = rootSessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !rsid.isEmpty {
            return rsid
        }
        return nil
    }
}

public struct AgentAnomalySummary: Codable, Sendable, Equatable {
    public let windowHours: Double?
    public let total: Int
    public let open: Int
    public let byStatus: [String: Int]
    public let bySeverity: [String: Int]
    public let byKind: [String: Int]
    public let openBySeverity: [String: Int]
    public let openByKind: [String: Int]

    public init(
        windowHours: Double? = nil,
        total: Int = 0,
        open: Int = 0,
        byStatus: [String: Int] = [:],
        bySeverity: [String: Int] = [:],
        byKind: [String: Int] = [:],
        openBySeverity: [String: Int] = [:],
        openByKind: [String: Int] = [:]
    ) {
        self.windowHours = windowHours
        self.total = total
        self.open = open
        self.byStatus = byStatus
        self.bySeverity = bySeverity
        self.byKind = byKind
        self.openBySeverity = openBySeverity
        self.openByKind = openByKind
    }

    private enum CodingKeys: String, CodingKey {
        case windowHours, total, open, byStatus, bySeverity, byKind, openBySeverity, openByKind
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.windowHours = try? c.decodeIfPresent(Double.self, forKey: .windowHours)
        self.total = (try? c.decode(Int.self, forKey: .total)) ?? 0
        self.open = (try? c.decode(Int.self, forKey: .open)) ?? 0
        self.byStatus = (try? c.decode([String: Int].self, forKey: .byStatus)) ?? [:]
        self.bySeverity = (try? c.decode([String: Int].self, forKey: .bySeverity)) ?? [:]
        self.byKind = (try? c.decode([String: Int].self, forKey: .byKind)) ?? [:]
        self.openBySeverity = (try? c.decode([String: Int].self, forKey: .openBySeverity)) ?? [:]
        self.openByKind = (try? c.decode([String: Int].self, forKey: .openByKind)) ?? [:]
    }

    public var openCriticalCount: Int {
        openBySeverity["critical"] ?? 0
    }

    public var openWarningCount: Int {
        openBySeverity["warning"] ?? 0
    }

    public var openInfoCount: Int {
        openBySeverity["info"] ?? 0
    }

    public static func computed(from anomalies: [AgentAnomalyRecord]) -> AgentAnomalySummary {
        var byStatus: [String: Int] = [:]
        var bySeverity: [String: Int] = [:]
        var byKind: [String: Int] = [:]
        var openBySeverity: [String: Int] = [:]
        var openByKind: [String: Int] = [:]
        var openCount = 0

        for item in anomalies {
            byStatus[item.status.rawValue, default: 0] += 1
            bySeverity[item.severity.rawValue, default: 0] += 1
            byKind[item.kind.rawValue, default: 0] += 1
            if item.status == .open {
                openCount += 1
                openBySeverity[item.severity.rawValue, default: 0] += 1
                openByKind[item.kind.rawValue, default: 0] += 1
            }
        }
        return AgentAnomalySummary(
            total: anomalies.count,
            open: openCount,
            byStatus: byStatus,
            bySeverity: bySeverity,
            byKind: byKind,
            openBySeverity: openBySeverity,
            openByKind: openByKind
        )
    }
}

public struct AgentAnomalyListResponse: Codable, Sendable, Equatable {
    public let generatedAt: Int64
    public let anomalies: [AgentAnomalyRecord]
    public let summary: AgentAnomalySummary
    public let unsupportedByHub: Bool

    public init(
        generatedAt: Int64 = 0,
        anomalies: [AgentAnomalyRecord] = [],
        summary: AgentAnomalySummary? = nil,
        unsupportedByHub: Bool = false
    ) {
        self.generatedAt = generatedAt
        self.anomalies = anomalies
        self.summary = summary ?? AgentAnomalySummary.computed(from: anomalies)
        self.unsupportedByHub = unsupportedByHub
    }

    private enum CodingKeys: String, CodingKey {
        case generatedAt, anomalies, summary
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.generatedAt = (try? c.decode(Int64.self, forKey: .generatedAt)) ?? 0
        self.anomalies = (try? c.decode([AgentAnomalyRecord].self, forKey: .anomalies)) ?? []
        self.summary = (try? c.decode(AgentAnomalySummary.self, forKey: .summary))
            ?? AgentAnomalySummary.computed(from: self.anomalies)
        self.unsupportedByHub = false
    }

    public static var unsupportedEmpty: AgentAnomalyListResponse {
        AgentAnomalyListResponse(generatedAt: 0, anomalies: [], summary: AgentAnomalySummary(), unsupportedByHub: true)
    }
}

public struct AgentAnomalyScanResponse: Codable, Sendable, Equatable {
    public let scannedSessions: Int
    public let detectedCount: Int
    public let created: [AgentAnomalyRecord]
    public let updated: [AgentAnomalyRecord]
    public let autoResolved: [AgentAnomalyRecord]
    public let anomalies: [AgentAnomalyRecord]
    public let summary: AgentAnomalySummary

    public init(
        scannedSessions: Int = 0,
        detectedCount: Int = 0,
        created: [AgentAnomalyRecord] = [],
        updated: [AgentAnomalyRecord] = [],
        autoResolved: [AgentAnomalyRecord] = [],
        anomalies: [AgentAnomalyRecord] = [],
        summary: AgentAnomalySummary? = nil
    ) {
        self.scannedSessions = scannedSessions
        self.detectedCount = detectedCount
        self.created = created
        self.updated = updated
        self.autoResolved = autoResolved
        self.anomalies = anomalies
        self.summary = summary ?? AgentAnomalySummary.computed(from: anomalies)
    }

    private enum CodingKeys: String, CodingKey {
        case scannedSessions, detectedCount, created, updated, autoResolved, anomalies, summary
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.scannedSessions = (try? c.decode(Int.self, forKey: .scannedSessions)) ?? 0
        self.detectedCount = (try? c.decode(Int.self, forKey: .detectedCount)) ?? 0
        self.created = (try? c.decode([AgentAnomalyRecord].self, forKey: .created)) ?? []
        self.updated = (try? c.decode([AgentAnomalyRecord].self, forKey: .updated)) ?? []
        self.autoResolved = (try? c.decode([AgentAnomalyRecord].self, forKey: .autoResolved)) ?? []
        self.anomalies = (try? c.decode([AgentAnomalyRecord].self, forKey: .anomalies)) ?? []
        self.summary = (try? c.decode(AgentAnomalySummary.self, forKey: .summary))
            ?? AgentAnomalySummary.computed(from: self.anomalies)
    }
}

public struct AgentAnomalyStatusUpdateResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let anomaly: AgentAnomalyRecord?

    public init(ok: Bool = true, anomaly: AgentAnomalyRecord? = nil) {
        self.ok = ok
        self.anomaly = anomaly
    }

    private enum CodingKeys: String, CodingKey {
        case ok, anomaly
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.anomaly = try? c.decodeIfPresent(AgentAnomalyRecord.self, forKey: .anomaly)
    }
}

// MARK: - Prompt Templates Models & Interpolator

public enum PromptTemplateCategory: Codable, Sendable, Equatable, Hashable, Identifiable {
    case engineering
    case review
    case ops
    case planning
    case custom
    case unknown(String)

    public static let standardCategories: [PromptTemplateCategory] = [
        .engineering, .review, .ops, .planning, .custom,
    ]

    public var rawValue: String {
        switch self {
        case .engineering: return "engineering"
        case .review: return "review"
        case .ops: return "ops"
        case .planning: return "planning"
        case .custom: return "custom"
        case .unknown(let raw): return raw
        }
    }

    public var id: String { rawValue }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "engineering": self = .engineering
        case "review": self = .review
        case "ops": self = .ops
        case "planning": self = .planning
        case "custom": self = .custom
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "custom"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum PromptTemplateScope: Codable, Sendable, Equatable, Hashable {
    case builtin
    case global
    case bot
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .builtin: return "builtin"
        case .global: return "global"
        case .bot: return "bot"
        case .unknown(let raw): return raw
        }
    }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "builtin", "built-in": self = .builtin
        case "global": self = .global
        case "bot": self = .bot
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "global"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public struct PromptTemplateVariable: Codable, Sendable, Equatable, Identifiable {
    public var id: String { name }
    public let name: String
    public let label: String?
    public let defaultValue: String?
    public let required: Bool

    public init(
        name: String,
        label: String? = nil,
        defaultValue: String? = nil,
        required: Bool = false
    ) {
        self.name = name
        self.label = label
        self.defaultValue = defaultValue
        self.required = required
    }

    private enum CodingKeys: String, CodingKey {
        case name, label, defaultValue, required
    }

    public init(from decoder: any Decoder) throws {
        if let single = try? decoder.singleValueContainer(),
           let plainName = try? single.decode(String.self) {
            self.name = plainName
            self.label = nil
            self.defaultValue = nil
            self.required = false
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.label = try? c.decodeIfPresent(String.self, forKey: .label)
        self.defaultValue = try? c.decodeIfPresent(String.self, forKey: .defaultValue)
        self.required = (try? c.decode(Bool.self, forKey: .required)) ?? false
    }

    public var displayLabel: String {
        if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return label
        }
        return name
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ")
            .capitalized
    }
}

public struct PromptTemplateSummary: Codable, Sendable, Equatable, Identifiable {
    public var id: String { slug }
    public let slug: String
    public var name: String { slug }
    public let title: String
    public let description: String
    public let category: PromptTemplateCategory
    public let scope: PromptTemplateScope
    public let defaultBotSlug: String?
    public let body: String?
    public var content: String? { body }
    public let variables: [PromptTemplateVariable]
    public let path: String?
    public let overridesBuiltin: Bool

    public init(
        slug: String,
        title: String,
        description: String = "",
        category: PromptTemplateCategory = .custom,
        scope: PromptTemplateScope = .global,
        defaultBotSlug: String? = nil,
        body: String? = nil,
        variables: [PromptTemplateVariable] = [],
        path: String? = nil,
        overridesBuiltin: Bool = false
    ) {
        self.slug = slug
        self.title = title
        self.description = description
        self.category = category
        self.scope = scope
        self.defaultBotSlug = defaultBotSlug
        self.body = body
        self.variables = variables
        self.path = path
        self.overridesBuiltin = overridesBuiltin
    }

    private enum CodingKeys: String, CodingKey {
        case slug, name, title, description, category, scope, source, defaultBotSlug, body, content, variables, path, overridesBuiltin
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedSlug = (try? c.decodeIfPresent(String.self, forKey: .slug))
            ?? (try? c.decodeIfPresent(String.self, forKey: .name))
            ?? ""
        self.slug = decodedSlug
        self.title = (try? c.decode(String.self, forKey: .title)) ?? (decodedSlug.isEmpty ? "Untitled" : decodedSlug)
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.category = (try? c.decode(PromptTemplateCategory.self, forKey: .category)) ?? .custom
        self.scope = (try? c.decodeIfPresent(PromptTemplateScope.self, forKey: .source))
            ?? (try? c.decodeIfPresent(PromptTemplateScope.self, forKey: .scope))
            ?? .global
        self.defaultBotSlug = try? c.decodeIfPresent(String.self, forKey: .defaultBotSlug)
        self.body = (try? c.decodeIfPresent(String.self, forKey: .body))
            ?? (try? c.decodeIfPresent(String.self, forKey: .content))
        self.variables = (try? c.decode([PromptTemplateVariable].self, forKey: .variables)) ?? []
        self.path = try? c.decodeIfPresent(String.self, forKey: .path)
        self.overridesBuiltin = (try? c.decode(Bool.self, forKey: .overridesBuiltin)) ?? false
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(slug, forKey: .name)
        try c.encode(title, forKey: .title)
        try c.encode(description, forKey: .description)
        try c.encode(category, forKey: .category)
        try c.encode(scope, forKey: .source)
        try c.encodeIfPresent(defaultBotSlug, forKey: .defaultBotSlug)
        try c.encodeIfPresent(body, forKey: .body)
        try c.encode(variables, forKey: .variables)
        try c.encodeIfPresent(path, forKey: .path)
        try c.encode(overridesBuiltin, forKey: .overridesBuiltin)
    }

    public func toDetail() -> PromptTemplateDetail? {
        guard let body else { return nil }
        return PromptTemplateDetail(
            slug: slug,
            title: title,
            description: description,
            category: category,
            scope: scope,
            defaultBotSlug: defaultBotSlug,
            body: body,
            variables: variables,
            path: path,
            overridesBuiltin: overridesBuiltin
        )
    }
}

public struct PromptTemplateDetail: Codable, Sendable, Equatable, Identifiable {
    public var id: String { slug }
    public let slug: String
    public var name: String { slug }
    public let title: String
    public let description: String
    public let category: PromptTemplateCategory
    public let scope: PromptTemplateScope
    public let defaultBotSlug: String?
    public let body: String
    public var content: String { body }
    public let variables: [PromptTemplateVariable]
    public let path: String?
    public let overridesBuiltin: Bool

    public init(
        slug: String,
        title: String,
        description: String = "",
        category: PromptTemplateCategory = .custom,
        scope: PromptTemplateScope = .global,
        defaultBotSlug: String? = nil,
        body: String,
        variables: [PromptTemplateVariable] = [],
        path: String? = nil,
        overridesBuiltin: Bool = false
    ) {
        self.slug = slug
        self.title = title
        self.description = description
        self.category = category
        self.scope = scope
        self.defaultBotSlug = defaultBotSlug
        self.body = body
        self.variables = variables
        self.path = path
        self.overridesBuiltin = overridesBuiltin
    }

    private enum CodingKeys: String, CodingKey {
        case slug, name, title, description, category, scope, source, defaultBotSlug, body, content, variables, path, overridesBuiltin
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedSlug = (try? c.decodeIfPresent(String.self, forKey: .slug))
            ?? (try? c.decodeIfPresent(String.self, forKey: .name))
            ?? ""
        self.slug = decodedSlug
        self.title = (try? c.decode(String.self, forKey: .title)) ?? (decodedSlug.isEmpty ? "Untitled" : decodedSlug)
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.category = (try? c.decode(PromptTemplateCategory.self, forKey: .category)) ?? .custom
        self.scope = (try? c.decodeIfPresent(PromptTemplateScope.self, forKey: .source))
            ?? (try? c.decodeIfPresent(PromptTemplateScope.self, forKey: .scope))
            ?? .global
        self.defaultBotSlug = try? c.decodeIfPresent(String.self, forKey: .defaultBotSlug)
        self.body = (try? c.decodeIfPresent(String.self, forKey: .body))
            ?? (try? c.decodeIfPresent(String.self, forKey: .content))
            ?? ""
        self.variables = (try? c.decode([PromptTemplateVariable].self, forKey: .variables)) ?? []
        self.path = try? c.decodeIfPresent(String.self, forKey: .path)
        self.overridesBuiltin = (try? c.decode(Bool.self, forKey: .overridesBuiltin)) ?? false
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(slug, forKey: .name)
        try c.encode(title, forKey: .title)
        try c.encode(description, forKey: .description)
        try c.encode(category, forKey: .category)
        try c.encode(scope, forKey: .source)
        try c.encodeIfPresent(defaultBotSlug, forKey: .defaultBotSlug)
        try c.encode(body, forKey: .body)
        try c.encode(variables, forKey: .variables)
        try c.encodeIfPresent(path, forKey: .path)
        try c.encode(overridesBuiltin, forKey: .overridesBuiltin)
    }

    public func toSummary() -> PromptTemplateSummary {
        PromptTemplateSummary(
            slug: slug,
            title: title,
            description: description,
            category: category,
            scope: scope,
            defaultBotSlug: defaultBotSlug,
            body: body,
            variables: variables,
            path: path,
            overridesBuiltin: overridesBuiltin
        )
    }

    /// Merges declared `variables` metadata with placeholders discovered in `body` in deterministic order.
    public var resolvedVariables: [PromptTemplateVariable] {
        PromptTemplateInterpolator.mergeVariables(declared: variables, body: body)
    }
}

public struct PromptTemplateListResponse: Codable, Sendable, Equatable {
    public let templates: [PromptTemplateSummary]
    public let unsupportedByHub: Bool

    public init(templates: [PromptTemplateSummary] = [], unsupportedByHub: Bool = false) {
        self.templates = templates
        self.unsupportedByHub = unsupportedByHub
    }

    private enum CodingKeys: String, CodingKey {
        case templates
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.templates = (try? c.decode([PromptTemplateSummary].self, forKey: .templates)) ?? []
        self.unsupportedByHub = false
    }

    public static var unsupportedEmpty: PromptTemplateListResponse {
        PromptTemplateListResponse(templates: [], unsupportedByHub: true)
    }
}

public struct PromptTemplateDetailResponse: Codable, Sendable, Equatable {
    public let template: PromptTemplateDetail?

    public init(template: PromptTemplateDetail?) {
        self.template = template
    }

    private enum CodingKeys: String, CodingKey {
        case template
    }

    public init(from decoder: any Decoder) throws {
        if let c = try? decoder.container(keyedBy: CodingKeys.self),
           let wrapped = try? c.decodeIfPresent(PromptTemplateDetail.self, forKey: .template) {
            self.template = wrapped
            return
        }
        self.template = try? PromptTemplateDetail(from: decoder)
    }
}

/// Pure Swift `{{variable}}` placeholder extractor, renderer, and clean draft-insertion helper.
public enum PromptTemplateInterpolator {
    /// Matches valid `{{varName}}` placeholders aligned with Hub `TEMPLATE_VARIABLE_NAME_REGEX`.
    private static let placeholderRegex: NSRegularExpression = {
        // swiftlint:disable:next force_try
        try! NSRegularExpression(pattern: #"\{\{\s*([A-Za-z_][A-Za-z0-9_-]{0,63})\s*\}\}"#, options: [])
    }()

    /// Extracts unique valid `{{varName}}` placeholders in order of first appearance.
    /// Unmatched braces (`{single}`, `{{unclosed`, `}}`, `{{}}`, `{{bad space}}`) are ignored.
    public static func extractPlaceholders(from template: String) -> [String] {
        guard !template.isEmpty else { return [] }
        let ns = template as NSString
        let matches = placeholderRegex.matches(
            in: template,
            options: [],
            range: NSRange(location: 0, length: ns.length)
        )
        var seen = Set<String>()
        var ordered: [String] = []
        for match in matches {
            guard match.numberOfRanges >= 2 else { continue }
            let nameRange = match.range(at: 1)
            guard nameRange.location != NSNotFound else { continue }
            let name = ns.substring(with: nameRange)
            if seen.insert(name).inserted {
                ordered.append(name)
            }
        }
        return ordered
    }

    /// Merges declared template variables with placeholders extracted from `body`, preserving order.
    public static func mergeVariables(
        declared: [PromptTemplateVariable],
        body: String
    ) -> [PromptTemplateVariable] {
        var declaredByName: [String: PromptTemplateVariable] = [:]
        for item in declared where !item.name.isEmpty {
            declaredByName[item.name] = item
        }
        var result: [PromptTemplateVariable] = []
        var seen = Set<String>()

        for name in extractPlaceholders(from: body) {
            if seen.insert(name).inserted {
                if let meta = declaredByName[name] {
                    result.append(meta)
                } else {
                    result.append(PromptTemplateVariable(name: name))
                }
            }
        }
        for item in declared where !item.name.isEmpty {
            if seen.insert(item.name).inserted {
                result.append(item)
            }
        }
        return result
    }

    /// Renders `template` by replacing valid `{{varName}}` placeholders with `values[varName]`
    /// (or `defaults[varName]` when missing/empty). Leaves unmatched braces intact and avoids
    /// injecting duplicate adjacent spaces when substituting values.
    public static func render(
        template: String,
        values: [String: String],
        defaults: [String: String] = [:],
        keepUnfilledPlaceholders: Bool = true
    ) -> String {
        guard !template.isEmpty else { return "" }
        let ns = template as NSString
        let matches = placeholderRegex.matches(
            in: template,
            options: [],
            range: NSRange(location: 0, length: ns.length)
        )
        guard !matches.isEmpty else { return template }

        var output = ""
        var cursor = 0

        for match in matches {
            let fullRange = match.range(at: 0)
            let nameRange = match.range(at: 1)
            if fullRange.location > cursor {
                output += ns.substring(with: NSRange(location: cursor, length: fullRange.location - cursor))
            }
            let varName = ns.substring(with: nameRange)
            let replacement: String
            if let provided = values[varName], !provided.isEmpty {
                replacement = provided
            } else if let fallback = defaults[varName] {
                replacement = fallback
            } else if keepUnfilledPlaceholders {
                replacement = ns.substring(with: fullRange)
            } else {
                replacement = ""
            }

            if replacement.isEmpty {
                let nextIndex = fullRange.location + fullRange.length
                let prevEndsWithSpace = output.last == " "
                let nextStartsWithSpace: Bool
                if nextIndex < ns.length {
                    nextStartsWithSpace = ns.substring(with: NSRange(location: nextIndex, length: 1)) == " "
                } else {
                    nextStartsWithSpace = false
                }
                if prevEndsWithSpace && nextStartsWithSpace {
                    output.removeLast()
                }
            } else {
                // Prevent accidental duplicate space if replacement itself has leading/trailing space
                var cleanReplacement = replacement
                if output.last == " " && cleanReplacement.first == " " {
                    cleanReplacement = String(cleanReplacement.dropFirst())
                }
                let nextIndex = fullRange.location + fullRange.length
                if nextIndex < ns.length,
                   ns.substring(with: NSRange(location: nextIndex, length: 1)) == " ",
                   cleanReplacement.last == " " {
                    cleanReplacement = String(cleanReplacement.dropLast())
                }
                output += cleanReplacement
            }

            cursor = fullRange.location + fullRange.length
        }

        if cursor < ns.length {
            output += ns.substring(with: NSRange(location: cursor, length: ns.length - cursor))
        }
        return output
    }

    /// Inserts rendered template text cleanly into an existing composer draft without duplicate spaces.
    public static func insertIntoDraft(existingDraft: String, renderedPrompt: String) -> String {
        let trimmedPrompt = renderedPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPrompt.isEmpty else { return existingDraft }
        let trimmedExisting = existingDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedExisting.isEmpty else { return trimmedPrompt }
        if existingDraft.hasSuffix("\n\n") {
            return existingDraft + trimmedPrompt
        }
        if existingDraft.hasSuffix("\n") {
            return existingDraft + "\n" + trimmedPrompt
        }
        return trimmedExisting + "\n\n" + trimmedPrompt
    }
}

// MARK: - L4 Bounded State Memory Cards Models

public enum MemoryCardScope: Codable, Sendable, Equatable, Hashable, Identifiable {
    case global
    case bot
    case project
    case unknown(String)

    public static let editableScopes: [MemoryCardScope] = [.global, .bot, .project]

    public var rawValue: String {
        switch self {
        case .global: return "global"
        case .bot: return "bot"
        case .project: return "project"
        case .unknown(let raw): return raw
        }
    }

    public var id: String { rawValue }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "global": self = .global
        case "bot": self = .bot
        case "project": self = .project
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "global"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public enum MemoryCardCategory: Codable, Sendable, Equatable, Hashable, Identifiable {
    case preference
    case env
    case map
    case pitfall
    case unknown(String)

    public static let editableCategories: [MemoryCardCategory] = [.preference, .env, .map, .pitfall]

    public var rawValue: String {
        switch self {
        case .preference: return "preference"
        case .env: return "env"
        case .map: return "map"
        case .pitfall: return "pitfall"
        case .unknown(let raw): return raw
        }
    }

    public var id: String { rawValue }

    public init(rawValue: String) {
        switch rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "preference": self = .preference
        case "env": self = .env
        case "map": self = .map
        case "pitfall": self = .pitfall
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        let raw = (try? single.decode(String.self)) ?? "preference"
        self.init(rawValue: raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(rawValue)
    }
}

public struct MemoryCardSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String {
        "\(scope.rawValue)::\(scopeId ?? "")::\(category.rawValue)::\(key)"
    }
    public let scope: MemoryCardScope
    public let scopeId: String?
    public let scopeLabel: String
    public let category: MemoryCardCategory
    public let key: String
    public let relativePath: String?
    public let summary: String
    public let tags: [String]
    public let updatedAt: String?
    public let verifiedAt: String?
    public let ttlDays: Int?
    public let expiresAt: String?
    public let isExpired: Bool
    public let isStale: Bool
    public let sourceSession: String?
    public let byteSize: Int
    public let hitCount: Int
    public let lastHitAt: Int64?
    public let botId: String?
    public let projectId: String?

    public init(
        scope: MemoryCardScope,
        scopeId: String? = nil,
        scopeLabel: String? = nil,
        category: MemoryCardCategory = .preference,
        key: String,
        relativePath: String? = nil,
        summary: String,
        tags: [String] = [],
        updatedAt: String? = nil,
        verifiedAt: String? = nil,
        ttlDays: Int? = nil,
        expiresAt: String? = nil,
        isExpired: Bool = false,
        isStale: Bool = false,
        sourceSession: String? = nil,
        byteSize: Int = 0,
        hitCount: Int = 0,
        lastHitAt: Int64? = nil,
        botId: String? = nil,
        projectId: String? = nil
    ) {
        self.scope = scope
        self.scopeId = scopeId ?? (scope == .bot ? botId : (scope == .project ? projectId : nil))
        self.scopeLabel = scopeLabel ?? self.scopeId ?? scope.rawValue
        self.category = category
        self.key = key
        self.relativePath = relativePath
        self.summary = summary
        self.tags = tags
        self.updatedAt = updatedAt
        self.verifiedAt = verifiedAt
        self.ttlDays = ttlDays
        self.expiresAt = expiresAt
        self.isExpired = isExpired
        self.isStale = isStale
        self.sourceSession = sourceSession
        self.byteSize = byteSize
        self.hitCount = hitCount
        self.lastHitAt = lastHitAt
        self.botId = botId ?? (scope == .bot ? self.scopeId : nil)
        self.projectId = projectId ?? (scope == .project ? self.scopeId : nil)
    }

    private enum CodingKeys: String, CodingKey {
        case scope, scopeId, scopeLabel, category, key, relativePath, summary, tags
        case updatedAt, verifiedAt, ttlDays, expiresAt, isExpired, isStale
        case sourceSession, byteSize, hitCount, lastHitAt, botId, projectId
    }

    private enum ExtraDecodeKeys: String, CodingKey {
        case stageTags
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let extra = try decoder.container(keyedBy: ExtraDecodeKeys.self)
        let decodedScope = (try? c.decode(MemoryCardScope.self, forKey: .scope)) ?? .global
        self.scope = decodedScope
        let decodedScopeId = try? c.decodeIfPresent(String.self, forKey: .scopeId)
        let decodedBotId = try? c.decodeIfPresent(String.self, forKey: .botId)
        let decodedProjectId = try? c.decodeIfPresent(String.self, forKey: .projectId)
        self.scopeId = decodedScopeId ?? (decodedScope == .bot ? decodedBotId : (decodedScope == .project ? decodedProjectId : nil))
        self.scopeLabel = (try? c.decode(String.self, forKey: .scopeLabel)) ?? self.scopeId ?? decodedScope.rawValue
        self.category = (try? c.decode(MemoryCardCategory.self, forKey: .category)) ?? .preference
        self.key = (try? c.decode(String.self, forKey: .key)) ?? ""
        self.relativePath = try? c.decodeIfPresent(String.self, forKey: .relativePath)
        self.summary = (try? c.decode(String.self, forKey: .summary)) ?? ""
        let rawTags = (try? c.decode([String].self, forKey: .tags)) ?? []
        let rawStageTags = (try? extra.decode([String].self, forKey: .stageTags)) ?? []
        self.tags = rawTags.isEmpty ? rawStageTags : rawTags
        if let strDate = try? c.decodeIfPresent(String.self, forKey: .updatedAt) {
            self.updatedAt = strDate
        } else if let ms = try? c.decodeIfPresent(Int64.self, forKey: .updatedAt) {
            let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000)
            let fmt = ISO8601DateFormatter()
            fmt.formatOptions = [.withFullDate]
            self.updatedAt = fmt.string(from: date)
        } else {
            self.updatedAt = nil
        }
        self.verifiedAt = try? c.decodeIfPresent(String.self, forKey: .verifiedAt)
        self.ttlDays = try? c.decodeIfPresent(Int.self, forKey: .ttlDays)
        self.expiresAt = try? c.decodeIfPresent(String.self, forKey: .expiresAt)
        self.isExpired = (try? c.decode(Bool.self, forKey: .isExpired)) ?? false
        self.isStale = (try? c.decode(Bool.self, forKey: .isStale)) ?? false
        self.sourceSession = try? c.decodeIfPresent(String.self, forKey: .sourceSession)
        self.byteSize = (try? c.decode(Int.self, forKey: .byteSize)) ?? 0
        self.hitCount = (try? c.decode(Int.self, forKey: .hitCount)) ?? 0
        self.lastHitAt = try? c.decodeIfPresent(Int64.self, forKey: .lastHitAt)
        self.botId = decodedBotId ?? (decodedScope == .bot ? self.scopeId : nil)
        self.projectId = decodedProjectId ?? (decodedScope == .project ? self.scopeId : nil)
    }

    /// Validates that a memory card key conforms to Hub's `MemoryCardKeyRegex` (`^[a-z0-9][a-z0-9._-]{1,63}$`).
    public static func isValidKey(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2, trimmed.count <= 64 else { return false }
        return trimmed.range(of: #"^[a-z0-9][a-z0-9._-]{1,63}$"#, options: .regularExpression) != nil
    }
}

public struct MemoryCardDetail: Codable, Sendable, Equatable, Identifiable {
    public var id: String { summaryRecord.id }
    public let scope: MemoryCardScope
    public let scopeId: String?
    public let scopeLabel: String
    public let category: MemoryCardCategory
    public let key: String
    public let relativePath: String?
    public let summary: String
    public let content: String
    public let tags: [String]
    public let updatedAt: String?
    public let verifiedAt: String?
    public let ttlDays: Int?
    public let expiresAt: String?
    public let isExpired: Bool
    public let isStale: Bool
    public let sourceSession: String?
    public let byteSize: Int
    public let hitCount: Int
    public let lastHitAt: Int64?
    public let botId: String?
    public let projectId: String?

    public init(
        scope: MemoryCardScope,
        scopeId: String? = nil,
        scopeLabel: String? = nil,
        category: MemoryCardCategory = .preference,
        key: String,
        relativePath: String? = nil,
        summary: String,
        content: String,
        tags: [String] = [],
        updatedAt: String? = nil,
        verifiedAt: String? = nil,
        ttlDays: Int? = nil,
        expiresAt: String? = nil,
        isExpired: Bool = false,
        isStale: Bool = false,
        sourceSession: String? = nil,
        byteSize: Int = 0,
        hitCount: Int = 0,
        lastHitAt: Int64? = nil,
        botId: String? = nil,
        projectId: String? = nil
    ) {
        self.scope = scope
        self.scopeId = scopeId ?? (scope == .bot ? botId : (scope == .project ? projectId : nil))
        self.scopeLabel = scopeLabel ?? self.scopeId ?? scope.rawValue
        self.category = category
        self.key = key
        self.relativePath = relativePath
        self.summary = summary
        self.content = content
        self.tags = tags
        self.updatedAt = updatedAt
        self.verifiedAt = verifiedAt
        self.ttlDays = ttlDays
        self.expiresAt = expiresAt
        self.isExpired = isExpired
        self.isStale = isStale
        self.sourceSession = sourceSession
        self.byteSize = byteSize
        self.hitCount = hitCount
        self.lastHitAt = lastHitAt
        self.botId = botId ?? (scope == .bot ? self.scopeId : nil)
        self.projectId = projectId ?? (scope == .project ? self.scopeId : nil)
    }

    private enum CodingKeys: String, CodingKey {
        case scope, scopeId, scopeLabel, category, key, relativePath, summary, content, body, tags
        case updatedAt, verifiedAt, ttlDays, expiresAt, isExpired, isStale
        case sourceSession, byteSize, hitCount, lastHitAt, botId, projectId
    }

    public init(from decoder: any Decoder) throws {
        let base = try MemoryCardSummary(from: decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.scope = base.scope
        self.scopeId = base.scopeId
        self.scopeLabel = base.scopeLabel
        self.category = base.category
        self.key = base.key
        self.relativePath = base.relativePath
        self.summary = base.summary
        self.content = (try? c.decodeIfPresent(String.self, forKey: .content))
            ?? (try? c.decodeIfPresent(String.self, forKey: .body))
            ?? ""
        self.tags = base.tags
        self.updatedAt = base.updatedAt
        self.verifiedAt = base.verifiedAt
        self.ttlDays = base.ttlDays
        self.expiresAt = base.expiresAt
        self.isExpired = base.isExpired
        self.isStale = base.isStale
        self.sourceSession = base.sourceSession
        self.byteSize = base.byteSize
        self.hitCount = base.hitCount
        self.lastHitAt = base.lastHitAt
        self.botId = base.botId
        self.projectId = base.projectId
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(scope, forKey: .scope)
        try c.encodeIfPresent(scopeId, forKey: .scopeId)
        try c.encode(scopeLabel, forKey: .scopeLabel)
        try c.encode(category, forKey: .category)
        try c.encode(key, forKey: .key)
        try c.encodeIfPresent(relativePath, forKey: .relativePath)
        try c.encode(summary, forKey: .summary)
        try c.encode(content, forKey: .content)
        try c.encode(tags, forKey: .tags)
        try c.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try c.encodeIfPresent(verifiedAt, forKey: .verifiedAt)
        try c.encodeIfPresent(ttlDays, forKey: .ttlDays)
        try c.encodeIfPresent(expiresAt, forKey: .expiresAt)
        try c.encode(isExpired, forKey: .isExpired)
        try c.encode(isStale, forKey: .isStale)
        try c.encodeIfPresent(sourceSession, forKey: .sourceSession)
        try c.encode(byteSize, forKey: .byteSize)
        try c.encode(hitCount, forKey: .hitCount)
        try c.encodeIfPresent(lastHitAt, forKey: .lastHitAt)
        try c.encodeIfPresent(botId, forKey: .botId)
        try c.encodeIfPresent(projectId, forKey: .projectId)
    }

    public var summaryRecord: MemoryCardSummary {
        MemoryCardSummary(
            scope: scope,
            scopeId: scopeId,
            scopeLabel: scopeLabel,
            category: category,
            key: key,
            relativePath: relativePath,
            summary: summary,
            tags: tags,
            updatedAt: updatedAt,
            verifiedAt: verifiedAt,
            ttlDays: ttlDays,
            expiresAt: expiresAt,
            isExpired: isExpired,
            isStale: isStale,
            sourceSession: sourceSession,
            byteSize: byteSize,
            hitCount: hitCount,
            lastHitAt: lastHitAt,
            botId: botId,
            projectId: projectId
        )
    }
}

public struct MemoryScopeQuotaUsage: Codable, Sendable, Equatable {
    public let used: Int
    public let limit: Int
    public let pitfallUsed: Int
    public let pitfallLimit: Int
    public let label: String?

    public init(used: Int = 0, limit: Int = 30, pitfallUsed: Int = 0, pitfallLimit: Int = 10, label: String? = nil) {
        self.used = used
        self.limit = limit
        self.pitfallUsed = pitfallUsed
        self.pitfallLimit = pitfallLimit
        self.label = label
    }

    private enum CodingKeys: String, CodingKey {
        case used, limit, pitfallUsed, pitfallLimit, label
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.used = (try? c.decode(Int.self, forKey: .used)) ?? 0
        self.limit = (try? c.decode(Int.self, forKey: .limit)) ?? 30
        self.pitfallUsed = (try? c.decode(Int.self, forKey: .pitfallUsed)) ?? 0
        self.pitfallLimit = (try? c.decode(Int.self, forKey: .pitfallLimit)) ?? 10
        self.label = try? c.decodeIfPresent(String.self, forKey: .label)
    }
}

public struct MemoryQuotasSnapshot: Codable, Sendable, Equatable {
    public let global: MemoryScopeQuotaUsage
    public let projects: [String: MemoryScopeQuotaUsage]
    public let bots: [String: MemoryScopeQuotaUsage]

    public init(
        global: MemoryScopeQuotaUsage = MemoryScopeQuotaUsage(),
        projects: [String: MemoryScopeQuotaUsage] = [:],
        bots: [String: MemoryScopeQuotaUsage] = [:]
    ) {
        self.global = global
        self.projects = projects
        self.bots = bots
    }

    private enum CodingKeys: String, CodingKey {
        case global, projects, bots
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.global = (try? c.decode(MemoryScopeQuotaUsage.self, forKey: .global)) ?? MemoryScopeQuotaUsage()
        self.projects = (try? c.decode([String: MemoryScopeQuotaUsage].self, forKey: .projects)) ?? [:]
        self.bots = (try? c.decode([String: MemoryScopeQuotaUsage].self, forKey: .bots)) ?? [:]
    }
}

public struct MemoryListResponse: Codable, Sendable, Equatable {
    public let cards: [MemoryCardSummary]
    public let quotas: MemoryQuotasSnapshot?
    public let unsupportedByHub: Bool

    public init(
        cards: [MemoryCardSummary] = [],
        quotas: MemoryQuotasSnapshot? = nil,
        unsupportedByHub: Bool = false
    ) {
        self.cards = cards
        self.quotas = quotas
        self.unsupportedByHub = unsupportedByHub
    }

    private enum CodingKeys: String, CodingKey {
        case cards, quotas
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.cards = (try? c.decode([MemoryCardSummary].self, forKey: .cards)) ?? []
        self.quotas = try? c.decodeIfPresent(MemoryQuotasSnapshot.self, forKey: .quotas)
        self.unsupportedByHub = false
    }

    public static var unsupportedEmpty: MemoryListResponse {
        MemoryListResponse(cards: [], quotas: nil, unsupportedByHub: true)
    }
}

public struct MemoryCardDetailResponse: Codable, Sendable, Equatable {
    public let card: MemoryCardDetail?

    public init(card: MemoryCardDetail?) {
        self.card = card
    }

    private enum CodingKeys: String, CodingKey {
        case card
    }

    public init(from decoder: any Decoder) throws {
        if let c = try? decoder.container(keyedBy: CodingKeys.self),
           let wrapped = try? c.decodeIfPresent(MemoryCardDetail.self, forKey: .card) {
            self.card = wrapped
            return
        }
        self.card = try? MemoryCardDetail(from: decoder)
    }
}

public struct MemoryCardUpsertRequest: Codable, Sendable, Equatable {
    public let scope: MemoryCardScope
    public let projectId: String?
    public let botId: String?
    public let category: MemoryCardCategory
    public let key: String
    public let summary: String
    public let content: String
    public let stageTags: [String]?
    public let ttlDays: Int?
    public let commitMessage: String?

    public init(
        scope: MemoryCardScope,
        projectId: String? = nil,
        botId: String? = nil,
        category: MemoryCardCategory = .preference,
        key: String,
        summary: String,
        content: String,
        stageTags: [String]? = nil,
        ttlDays: Int? = nil,
        commitMessage: String? = nil
    ) {
        self.scope = scope
        self.projectId = scope == .project ? projectId : nil
        self.botId = scope == .bot ? botId : nil
        self.category = category
        self.key = key
        self.summary = summary
        self.content = content
        let normalizedTags = stageTags?.filter { !$0.isEmpty }
        self.stageTags = (normalizedTags?.isEmpty == false ? normalizedTags : nil)
        self.ttlDays = ttlDays
        self.commitMessage = commitMessage
    }
}

public struct MemoryCardUpsertResponse: Codable, Sendable, Equatable {
    public let card: MemoryCardDetail
    public let commitOid: String?

    public init(card: MemoryCardDetail, commitOid: String? = nil) {
        self.card = card
        self.commitOid = commitOid
    }

    private enum CodingKeys: String, CodingKey {
        case card, commitOid
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.card = try c.decode(MemoryCardDetail.self, forKey: .card)
        self.commitOid = try? c.decodeIfPresent(String.self, forKey: .commitOid)
    }
}

public struct MemoryCardDeleteResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let commitOid: String?
    public let relativePath: String?

    public init(ok: Bool = true, commitOid: String? = nil, relativePath: String? = nil) {
        self.ok = ok
        self.commitOid = commitOid
        self.relativePath = relativePath
    }

    private enum CodingKeys: String, CodingKey {
        case ok, commitOid, relativePath
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        self.commitOid = try? c.decodeIfPresent(String.self, forKey: .commitOid)
        self.relativePath = try? c.decodeIfPresent(String.self, forKey: .relativePath)
    }
}
