import Foundation

// MARK: - Shared Backend Subagent Contract Models

public struct SubagentErrorGroup: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { key }
    public let key: String
    public let toolName: String?
    public let count: Int
    public let sampleMessage: String?

    public init(
        key: String,
        toolName: String? = nil,
        count: Int,
        sampleMessage: String? = nil
    ) {
        self.key = key
        self.toolName = toolName
        self.count = count
        self.sampleMessage = sampleMessage
    }
}

public struct SubagentUsageMetrics: Codable, Sendable, Equatable, Hashable {
    public let inputTokens: Int?
    public let outputTokens: Int?
    public let cachedTokens: Int?

    public init(
        inputTokens: Int? = nil,
        outputTokens: Int? = nil,
        cachedTokens: Int? = nil
    ) {
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cachedTokens = cachedTokens
    }

    public var totalTokens: Int {
        (inputTokens ?? 0) + (outputTokens ?? 0)
    }
}

public enum SubagentStatus: String, Codable, Sendable, Equatable, Hashable {
    case running
    case completed
    case error
    case cancelled

    public init(rawFlexible: String?) {
        switch (rawFlexible ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "running", "in_progress", "pending":
            self = .running
        case "error", "failed":
            self = .error
        case "cancelled", "canceled":
            self = .cancelled
        default:
            self = .completed
        }
    }
}

public struct SubagentSummaryRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String { subagentId }
    public let subagentId: String
    public let turnIndex: Int
    public let parentCallId: String?
    public let role: String?
    public let agentType: String?
    public let model: String?
    public let status: SubagentStatus
    public let promptPreview: String?
    public let prompt: String?
    public let summaryPreview: String?
    public let finalReport: String?
    public let workspaceUris: [String]?
    public let startedAt: Int64
    public let completedAt: Int64?
    public let durationMs: Int64?
    public let stepCount: Int
    public let successCount: Int
    public let errorCount: Int
    public let highErrorRate: Bool
    public let errorGroups: [SubagentErrorGroup]
    public let currentAction: String?
    public let thinkingPreview: String?
    public let usage: SubagentUsageMetrics?

    public init(
        subagentId: String,
        turnIndex: Int,
        parentCallId: String? = nil,
        role: String? = nil,
        agentType: String? = nil,
        model: String? = nil,
        status: SubagentStatus = .completed,
        promptPreview: String? = nil,
        prompt: String? = nil,
        summaryPreview: String? = nil,
        finalReport: String? = nil,
        workspaceUris: [String]? = nil,
        startedAt: Int64 = 0,
        completedAt: Int64? = nil,
        durationMs: Int64? = nil,
        stepCount: Int = 0,
        successCount: Int = 0,
        errorCount: Int = 0,
        highErrorRate: Bool = false,
        errorGroups: [SubagentErrorGroup] = [],
        currentAction: String? = nil,
        thinkingPreview: String? = nil,
        usage: SubagentUsageMetrics? = nil
    ) {
        self.subagentId = subagentId
        self.turnIndex = turnIndex
        self.parentCallId = parentCallId
        self.role = role
        self.agentType = agentType
        self.model = model
        self.status = status
        self.promptPreview = promptPreview
        self.prompt = prompt
        self.summaryPreview = summaryPreview
        self.finalReport = finalReport
        self.workspaceUris = workspaceUris
        self.startedAt = startedAt
        self.completedAt = completedAt
        self.durationMs = durationMs
        self.stepCount = stepCount
        self.successCount = successCount
        self.errorCount = errorCount
        self.highErrorRate = highErrorRate
        self.errorGroups = errorGroups
        self.currentAction = currentAction
        self.thinkingPreview = thinkingPreview
        self.usage = usage
    }

    private enum CodingKeys: String, CodingKey {
        case subagentId, turnIndex, parentCallId, role, agentType, model, status
        case promptPreview, prompt, summaryPreview, finalReport, workspaceUris
        case startedAt, completedAt, durationMs
        case stepCount, successCount, errorCount, highErrorRate, errorGroups
        case currentAction, thinkingPreview, usage
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        subagentId = try c.decode(String.self, forKey: .subagentId)
        turnIndex = try c.decodeIfPresent(Int.self, forKey: .turnIndex) ?? 0
        parentCallId = try c.decodeIfPresent(String.self, forKey: .parentCallId)
        role = try c.decodeIfPresent(String.self, forKey: .role)
        agentType = try c.decodeIfPresent(String.self, forKey: .agentType)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        let rawStatus = try c.decodeIfPresent(String.self, forKey: .status)
        status = SubagentStatus(rawFlexible: rawStatus)
        promptPreview = try c.decodeIfPresent(String.self, forKey: .promptPreview)
        prompt = try c.decodeIfPresent(String.self, forKey: .prompt)
        summaryPreview = try c.decodeIfPresent(String.self, forKey: .summaryPreview)
        finalReport = try c.decodeIfPresent(String.self, forKey: .finalReport)
        workspaceUris = try c.decodeIfPresent([String].self, forKey: .workspaceUris)
        startedAt = try c.decodeIfPresent(Int64.self, forKey: .startedAt) ?? 0
        completedAt = try c.decodeIfPresent(Int64.self, forKey: .completedAt)
        durationMs = try c.decodeIfPresent(Int64.self, forKey: .durationMs)
        stepCount = try c.decodeIfPresent(Int.self, forKey: .stepCount) ?? 0
        successCount = try c.decodeIfPresent(Int.self, forKey: .successCount) ?? 0
        errorCount = try c.decodeIfPresent(Int.self, forKey: .errorCount) ?? 0
        let decodedHigh = try c.decodeIfPresent(Bool.self, forKey: .highErrorRate)
        highErrorRate = decodedHigh ?? SubagentTimelineParser.isHighErrorRate(stepCount: stepCount, errorCount: errorCount)
        errorGroups = try c.decodeIfPresent([SubagentErrorGroup].self, forKey: .errorGroups) ?? []
        currentAction = try c.decodeIfPresent(String.self, forKey: .currentAction)
        thinkingPreview = try c.decodeIfPresent(String.self, forKey: .thinkingPreview)
        usage = try c.decodeIfPresent(SubagentUsageMetrics.self, forKey: .usage)
    }
}

public struct SessionSubagentsResponse: Codable, Sendable, Equatable {
    public let sessionId: String
    public let subagents: [SubagentSummaryRecord]

    public init(sessionId: String, subagents: [SubagentSummaryRecord] = []) {
        self.sessionId = sessionId
        self.subagents = subagents
    }
}

public struct SubagentEventsResponse: Codable, Sendable, Equatable {
    public let sessionId: String
    public let subagentId: String
    public let summary: SubagentSummaryRecord?
    public let events: [SessionEvent]
    public let hasMore: Bool
    public let totalCount: Int
    public let errorCount: Int

    public init(
        sessionId: String,
        subagentId: String,
        summary: SubagentSummaryRecord? = nil,
        events: [SessionEvent] = [],
        hasMore: Bool = false,
        totalCount: Int = 0,
        errorCount: Int = 0
    ) {
        self.sessionId = sessionId
        self.subagentId = subagentId
        self.summary = summary
        self.events = events
        self.hasMore = hasMore
        self.totalCount = totalCount
        self.errorCount = errorCount
    }
}

// MARK: - View & Trace Models

public struct SubagentTraceStep: Sendable, Equatable, Identifiable {
    public let id: String
    public let callId: String?
    public let toolName: String
    public let detail: String?
    public let inputText: String?
    public let outputText: String?
    public let durationMs: Int64?
    public let isRunning: Bool
    public let isError: Bool
    public let createdAt: Int64

    public init(
        id: String,
        callId: String? = nil,
        toolName: String,
        detail: String? = nil,
        inputText: String? = nil,
        outputText: String? = nil,
        durationMs: Int64? = nil,
        isRunning: Bool = false,
        isError: Bool = false,
        createdAt: Int64 = 0
    ) {
        self.id = id
        self.callId = callId
        self.toolName = toolName
        self.detail = detail
        self.inputText = inputText
        self.outputText = outputText
        self.durationMs = durationMs
        self.isRunning = isRunning
        self.isError = isError
        self.createdAt = createdAt
    }
}

public struct SubagentErrorCluster: Sendable, Equatable, Identifiable {
    public let id: String
    public let signature: String
    public let toolName: String
    public let sampleMessage: String
    public let count: Int
    public let steps: [SubagentTraceStep]

    public init(
        id: String,
        signature: String,
        toolName: String,
        sampleMessage: String,
        count: Int,
        steps: [SubagentTraceStep]
    ) {
        self.id = id
        self.signature = signature
        self.toolName = toolName
        self.sampleMessage = sampleMessage
        self.count = count
        self.steps = steps
    }
}

public struct SubagentThoughtItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let seq: Int
    public let text: String
    public let stepIndex: Int?
    public let createdAt: Int64

    public init(
        id: String,
        seq: Int,
        text: String,
        stepIndex: Int? = nil,
        createdAt: Int64 = 0
    ) {
        self.id = id
        self.seq = seq
        self.text = text
        self.stepIndex = stepIndex
        self.createdAt = createdAt
    }
}

public struct SubagentMessageItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let seq: Int
    public let text: String
    public let isFinalReport: Bool
    public let stepIndex: Int?
    public let createdAt: Int64

    public init(
        id: String,
        seq: Int,
        text: String,
        isFinalReport: Bool = false,
        stepIndex: Int? = nil,
        createdAt: Int64 = 0
    ) {
        self.id = id
        self.seq = seq
        self.text = text
        self.isFinalReport = isFinalReport
        self.stepIndex = stepIndex
        self.createdAt = createdAt
    }
}

public enum SubagentTraceItem: Sendable, Equatable, Identifiable {
    case thought(SubagentThoughtItem)
    case message(SubagentMessageItem)
    case step(SubagentTraceStep)
    case errorCluster(SubagentErrorCluster)

    public var id: String {
        switch self {
        case .thought(let t): return "thought-\(t.id)"
        case .message(let m): return "message-\(m.id)"
        case .step(let s): return "step-\(s.id)"
        case .errorCluster(let c): return "cluster-\(c.id)"
        }
    }
}

public struct SubagentLaneViewModel: Sendable, Equatable, Identifiable {
    public var id: String { subagentId }
    public let subagentId: String
    public let turnIndex: Int
    public let parentCallId: String?
    public let displayRole: String
    public let agentType: String?
    public let model: String?
    public let status: SubagentStatus
    public let promptPreview: String?
    public let prompt: String?
    public let summaryPreview: String?
    public let finalReport: String?
    public let workspaceUris: [String]
    public let startedAt: Int64
    public let completedAt: Int64?
    public let durationMs: Int64?
    public let stepCount: Int
    public let successCount: Int
    public let errorCount: Int
    public let highErrorRate: Bool
    public let errorGroups: [SubagentErrorGroup]
    public let currentAction: String?
    public let thinkingPreview: String?
    public let usage: SubagentUsageMetrics?

    public init(
        subagentId: String,
        turnIndex: Int,
        parentCallId: String? = nil,
        displayRole: String,
        agentType: String? = nil,
        model: String? = nil,
        status: SubagentStatus,
        promptPreview: String? = nil,
        prompt: String? = nil,
        summaryPreview: String? = nil,
        finalReport: String? = nil,
        workspaceUris: [String] = [],
        startedAt: Int64 = 0,
        completedAt: Int64? = nil,
        durationMs: Int64? = nil,
        stepCount: Int = 0,
        successCount: Int = 0,
        errorCount: Int = 0,
        highErrorRate: Bool = false,
        errorGroups: [SubagentErrorGroup] = [],
        currentAction: String? = nil,
        thinkingPreview: String? = nil,
        usage: SubagentUsageMetrics? = nil
    ) {
        self.subagentId = subagentId
        self.turnIndex = turnIndex
        self.parentCallId = parentCallId
        self.displayRole = displayRole
        self.agentType = agentType
        self.model = model
        self.status = status
        self.promptPreview = promptPreview
        self.prompt = prompt
        self.summaryPreview = summaryPreview
        self.finalReport = finalReport
        self.workspaceUris = workspaceUris
        self.startedAt = startedAt
        self.completedAt = completedAt
        self.durationMs = durationMs
        self.stepCount = stepCount
        self.successCount = successCount
        self.errorCount = errorCount
        self.highErrorRate = highErrorRate
        self.errorGroups = errorGroups
        self.currentAction = currentAction
        self.thinkingPreview = thinkingPreview
        self.usage = usage
    }

    public var errorRate: Double {
        guard stepCount > 0 else { return 0 }
        return Double(errorCount) / Double(stepCount)
    }

    public var effectiveDurationMs: Int64 {
        if let durationMs, durationMs > 0 { return durationMs }
        if startedAt > 0, let completedAt, completedAt >= startedAt {
            return completedAt - startedAt
        }
        return 0
    }
}

// MARK: - Pure Parser, Error Clustering & Sanitization

public enum SubagentTimelineParser: Sendable {
    private static let uuidPrefixPattern = try! NSRegularExpression(
        pattern: "^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$",
        options: [.caseInsensitive]
    )
    private static let hex32PrefixPattern = try! NSRegularExpression(
        pattern: "^([0-9a-f]{32}):(.+)$",
        options: [.caseInsensitive]
    )
    private static let namedPrefixPattern = try! NSRegularExpression(
        pattern: "^((?:subagent|agent|swarm|worker)[-_][a-zA-Z0-9_-]{3,64}):(.+)$",
        options: [.caseInsensitive]
    )
    private static let rawInternalIdPattern = try! NSRegularExpression(
        pattern: #"\b(?:ws|sess|bot|node|run|turn|chk)_[a-f0-9-]{6,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{32}\b|\b(?:subagent|agent|worker|swarm)[-_][0-9a-f]{6,32}\b"#,
        options: [.caseInsensitive]
    )
    private static let truncatedAgentHexPattern = try! NSRegularExpression(
        pattern: #"\b(subagent|agent|worker)\s*[:#_-]?\s*(?=[0-9a-f]{6,16}\b)(?:[0-9a-f]*\d[0-9a-f]*|[0-9a-f]{8,16})\b"#,
        options: [.caseInsensitive]
    )

    public static func isHighErrorRate(
        stepCount: Int,
        errorCount: Int,
        maxConsecutiveErrors: Int = 0
    ) -> Bool {
        guard errorCount > 0 else { return false }
        if maxConsecutiveErrors >= 5 { return true }
        if stepCount > 0 && Double(errorCount) / Double(stepCount) >= 0.30 { return true }
        return false
    }

    public static func parseSubagentCallIdPrefix(_ callId: String?) -> (subagentId: String, innerCallId: String)? {
        guard let raw = callId?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.contains(":") else {
            return nil
        }
        let ns = raw as NSString
        let range = NSRange(location: 0, length: ns.length)
        for regex in [uuidPrefixPattern, hex32PrefixPattern, namedPrefixPattern] {
            if let match = regex.firstMatch(in: raw, options: [], range: range),
               match.numberOfRanges >= 3 {
                let subId = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
                let inner = ns.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !subId.isEmpty && !inner.isEmpty {
                    return (subId, inner)
                }
            }
        }
        return nil
    }

    /// Isolates subagent lifecycle & internal tool events out of the main turn tool timeline.
    public static func isSubagentInternalEvent(_ event: SessionEvent) -> Bool {
        switch event.kind {
        case "subagent_spawn", "subagent_progress", "subagent_done", "subagent_thought", "subagent_message":
            return true
        case "tool_call", "tool_result", "tool_start", "tool_end":
            if event.payload["isSubagentTool"]?.boolValue == true {
                return true
            }
            let callId = event.payload["callId"]?.stringValue ?? event.payload["toolCallId"]?.stringValue
            if parseSubagentCallIdPrefix(callId) != nil {
                return true
            }
            return false
        default:
            return false
        }
    }

    public static func sanitizeInternalIds(_ text: String) -> String {
        guard !text.isEmpty else { return "" }
        var current = text
        let fullRange = { NSRange(location: 0, length: (current as NSString).length) }
        current = rawInternalIdPattern.stringByReplacingMatches(in: current, options: [], range: fullRange(), withTemplate: "")
        current = truncatedAgentHexPattern.stringByReplacingMatches(in: current, options: [], range: fullRange(), withTemplate: "$1")
        current = current.replacingOccurrences(of: #"\(\s*\)"#, with: "", options: .regularExpression)
        current = current.replacingOccurrences(of: #"\[\s*\]"#, with: "", options: .regularExpression)
        current = current.replacingOccurrences(of: #"\s*[·•|-]\s*(?=[·•|-]|$)"#, with: "", options: .regularExpression)
        current = current.replacingOccurrences(of: #"^\s*[·•|-]\s*"#, with: "", options: .regularExpression)
        current = current.replacingOccurrences(of: #"\s{2,}"#, with: " ", options: .regularExpression)
        return current.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func resolveCleanRole(_ role: String?, index: Int) -> String {
        let cleaned = sanitizeInternalIds(role ?? "")
        let lower = cleaned.lowercased()
        if cleaned.isEmpty || lower == "subagent" || lower == "agent" || lower == "worker" {
            return "子代理 #\(index + 1)"
        }
        return cleaned
    }

    public static func buildLanesByTurn(
        events: [SessionEvent],
        summaries: [SubagentSummaryRecord] = []
    ) -> [Int: [SubagentLaneViewModel]] {
        struct MutableLane {
            let subagentId: String
            var turnIndex: Int
            var parentCallId: String?
            var role: String?
            var agentType: String?
            var model: String?
            var status: SubagentStatus = .running
            var promptPreview: String?
            var prompt: String?
            var summaryPreview: String?
            var finalReport: String?
            var workspaceUris: [String] = []
            var startedAt: Int64 = 0
            var completedAt: Int64?
            var durationMs: Int64?
            var explicitStepCount: Int?
            var explicitSuccessCount: Int?
            var explicitErrorCount: Int?
            var explicitHighErrorRate: Bool?
            var explicitErrorGroups: [SubagentErrorGroup] = []
            var currentAction: String?
            var thinkingPreview: String?
            var usage: SubagentUsageMetrics?
            var toolEvents: [SessionEvent] = []
        }

        var lanesByKey: [String: MutableLane] = [:]
        var orderByTurn: [Int: [String]] = [:]

        func keyFor(turnIndex: Int, subagentId: String) -> String {
            "\(turnIndex)::\(subagentId)"
        }

        func ensureLane(turnIndex: Int, subagentId: String) -> String {
            let k = keyFor(turnIndex: turnIndex, subagentId: subagentId)
            if lanesByKey[k] == nil {
                lanesByKey[k] = MutableLane(subagentId: subagentId, turnIndex: turnIndex)
                orderByTurn[turnIndex, default: []].append(subagentId)
            }
            return k
        }

        // 1. Seed from durable summaries first (authoritative aggregate metrics)
        for summary in summaries where !summary.subagentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let k = ensureLane(turnIndex: summary.turnIndex, subagentId: summary.subagentId)
            var lane = lanesByKey[k]!
            if let v = summary.parentCallId, !v.isEmpty { lane.parentCallId = v }
            if let v = summary.role, !v.isEmpty { lane.role = v }
            if let v = summary.agentType, !v.isEmpty { lane.agentType = v }
            if let v = summary.model, !v.isEmpty { lane.model = v }
            lane.status = summary.status
            if let v = summary.promptPreview, !v.isEmpty { lane.promptPreview = v }
            if let v = summary.prompt, !v.isEmpty { lane.prompt = v }
            if let v = summary.summaryPreview, !v.isEmpty { lane.summaryPreview = v }
            if let v = summary.finalReport, !v.isEmpty { lane.finalReport = v }
            if let uris = summary.workspaceUris, !uris.isEmpty { lane.workspaceUris = uris }
            if summary.startedAt > 0 { lane.startedAt = summary.startedAt }
            if let c = summary.completedAt, c > 0 { lane.completedAt = c }
            if let d = summary.durationMs, d >= 0 { lane.durationMs = d }
            lane.explicitStepCount = max(lane.explicitStepCount ?? 0, summary.stepCount)
            lane.explicitSuccessCount = max(lane.explicitSuccessCount ?? 0, summary.successCount)
            lane.explicitErrorCount = max(lane.explicitErrorCount ?? 0, summary.errorCount)
            if summary.highErrorRate { lane.explicitHighErrorRate = true }
            if !summary.errorGroups.isEmpty { lane.explicitErrorGroups = summary.errorGroups }
            if let v = summary.currentAction, !v.isEmpty { lane.currentAction = v }
            if let v = summary.thinkingPreview, !v.isEmpty { lane.thinkingPreview = v }
            if let u = summary.usage { lane.usage = u }
            lanesByKey[k] = lane
        }

        // 2. Fold stream events (`subagent_spawn`, `subagent_progress`, `subagent_done`, and internal tool events)
        for ev in events {
            let p = ev.payload
            switch ev.kind {
            case "subagent_spawn":
                guard let subId = p["subagentId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !subId.isEmpty else { continue }
                let k = ensureLane(turnIndex: ev.turnIndex, subagentId: subId)
                var lane = lanesByKey[k]!
                if let r = p["role"]?.stringValue, !r.isEmpty, lane.role == nil { lane.role = r }
                if let t = p["agentType"]?.stringValue, !t.isEmpty, lane.agentType == nil { lane.agentType = t }
                if let m = p["model"]?.stringValue, !m.isEmpty, lane.model == nil { lane.model = m }
                if let pp = p["promptPreview"]?.stringValue, !pp.isEmpty, lane.promptPreview == nil { lane.promptPreview = pp }
                if let pr = p["prompt"]?.stringValue, !pr.isEmpty, lane.prompt == nil { lane.prompt = pr }
                if let pc = p["parentCallId"]?.stringValue, !pc.isEmpty, lane.parentCallId == nil { lane.parentCallId = pc }
                if lane.workspaceUris.isEmpty, let arr = p["workspaceUris"]?.arrayValue {
                    lane.workspaceUris = arr.compactMap(\.stringValue).filter { !$0.isEmpty }
                }
                let startTs = int64Value(p["startedAt"]) ?? ev.createdAt
                if lane.startedAt == 0 || (startTs > 0 && startTs < lane.startedAt) {
                    lane.startedAt = startTs
                }
                lanesByKey[k] = lane

            case "subagent_progress":
                guard let subId = p["subagentId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !subId.isEmpty else { continue }
                let k = ensureLane(turnIndex: ev.turnIndex, subagentId: subId)
                var lane = lanesByKey[k]!
                if let sc = p["stepCount"]?.intValue { lane.explicitStepCount = max(lane.explicitStepCount ?? 0, sc) }
                if let ok = p["successCount"]?.intValue { lane.explicitSuccessCount = max(lane.explicitSuccessCount ?? 0, ok) }
                if let err = p["errorCount"]?.intValue { lane.explicitErrorCount = max(lane.explicitErrorCount ?? 0, err) }
                let consec = p["consecutiveErrorCount"]?.intValue ?? 0
                if isHighErrorRate(stepCount: lane.explicitStepCount ?? 0, errorCount: lane.explicitErrorCount ?? 0, maxConsecutiveErrors: consec) {
                    lane.explicitHighErrorRate = true
                }
                if let act = p["currentAction"]?.stringValue, !act.isEmpty { lane.currentAction = act }
                if let th = p["thinkingPreview"]?.stringValue, !th.isEmpty { lane.thinkingPreview = th }
                let groups = parseErrorGroups(p["errorGroups"])
                if !groups.isEmpty { lane.explicitErrorGroups = groups }
                if let u = parseUsage(p["usage"]) { lane.usage = u }
                if lane.startedAt == 0 { lane.startedAt = ev.createdAt }
                lanesByKey[k] = lane

            case "subagent_done":
                guard let subId = p["subagentId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !subId.isEmpty else { continue }
                let k = ensureLane(turnIndex: ev.turnIndex, subagentId: subId)
                var lane = lanesByKey[k]!
                lane.status = SubagentStatus(rawFlexible: p["status"]?.stringValue)
                if let r = p["role"]?.stringValue, !r.isEmpty, lane.role == nil { lane.role = r }
                if let t = p["agentType"]?.stringValue, !t.isEmpty, lane.agentType == nil { lane.agentType = t }
                if let m = p["model"]?.stringValue, !m.isEmpty, lane.model == nil { lane.model = m }
                if let sp = p["summaryPreview"]?.stringValue, !sp.isEmpty { lane.summaryPreview = sp }
                if let fr = p["finalReport"]?.stringValue, !fr.isEmpty { lane.finalReport = fr }
                if let dur = int64Value(p["durationMs"]), dur >= 0 { lane.durationMs = dur }
                let doneTs = int64Value(p["completedAt"]) ?? ev.createdAt
                lane.completedAt = doneTs
                if lane.startedAt == 0 {
                    if let s = int64Value(p["startedAt"]), s > 0 {
                        lane.startedAt = s
                    } else if let dur = lane.durationMs {
                        lane.startedAt = max(0, doneTs - dur)
                    } else {
                        lane.startedAt = doneTs
                    }
                }
                if let sc = p["stepCount"]?.intValue { lane.explicitStepCount = max(lane.explicitStepCount ?? 0, sc) }
                if let ok = p["successCount"]?.intValue { lane.explicitSuccessCount = max(lane.explicitSuccessCount ?? 0, ok) }
                if let err = p["errorCount"]?.intValue { lane.explicitErrorCount = max(lane.explicitErrorCount ?? 0, err) }
                if p["highErrorRate"]?.boolValue == true { lane.explicitHighErrorRate = true }
                let groups = parseErrorGroups(p["errorGroups"])
                if !groups.isEmpty { lane.explicitErrorGroups = groups }
                if let u = parseUsage(p["usage"]) { lane.usage = u }
                lanesByKey[k] = lane

            case "tool_call", "tool_result", "tool_start", "tool_end":
                let callId = p["callId"]?.stringValue ?? p["toolCallId"]?.stringValue
                let parsedPrefix = parseSubagentCallIdPrefix(callId)
                let isChild = (p["isSubagentTool"]?.boolValue == true) || parsedPrefix != nil
                guard isChild else { continue }
                guard let subId = (p["subagentId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines))
                    .flatMap({ $0.isEmpty ? nil : $0 }) ?? parsedPrefix?.subagentId else {
                    continue
                }
                let k = ensureLane(turnIndex: ev.turnIndex, subagentId: subId)
                var lane = lanesByKey[k]!
                if let r = p["subagentRole"]?.stringValue, !r.isEmpty, lane.role == nil { lane.role = r }
                if let pp = p["subagentPromptPreview"]?.stringValue, !pp.isEmpty, lane.promptPreview == nil { lane.promptPreview = pp }
                if lane.startedAt == 0 && ev.createdAt > 0 { lane.startedAt = ev.createdAt }
                lane.toolEvents.append(ev)
                lanesByKey[k] = lane

            default:
                continue
            }
        }

        // 3. Finalize per-turn immutable ViewModels
        var result: [Int: [SubagentLaneViewModel]] = [:]
        for (turnIndex, ids) in orderByTurn {
            var turnLanes: [SubagentLaneViewModel] = []
            for (idx, subId) in ids.enumerated() {
                guard let lane = lanesByKey[keyFor(turnIndex: turnIndex, subagentId: subId)] else { continue }
                let pairedSteps = pairToolSteps(from: lane.toolEvents)
                let localStats = computeLocalStepStats(pairedSteps)

                let stepCount = max(lane.explicitStepCount ?? 0, localStats.stepCount)
                let errorCount = max(lane.explicitErrorCount ?? 0, localStats.errorCount)
                let successCount = lane.explicitSuccessCount ?? max(0, stepCount - errorCount)
                let highError = (lane.explicitHighErrorRate == true)
                    || isHighErrorRate(
                        stepCount: stepCount,
                        errorCount: errorCount,
                        maxConsecutiveErrors: localStats.maxConsecutiveErrors
                    )
                let errorGroups = lane.explicitErrorGroups.isEmpty ? localStats.errorGroups : lane.explicitErrorGroups

                var resolvedStatus = lane.status
                if resolvedStatus == .running && !pairedSteps.isEmpty && !pairedSteps.contains(where: \.isRunning) {
                    let allErr = pairedSteps.allSatisfy(\.isError)
                    resolvedStatus = allErr ? .error : .completed
                }

                var resolvedDuration = lane.durationMs
                if resolvedDuration == nil {
                    if lane.startedAt > 0, let doneTs = lane.completedAt, doneTs >= lane.startedAt {
                        resolvedDuration = doneTs - lane.startedAt
                    } else {
                        let summed = pairedSteps.reduce(Int64(0)) { $0 + ($1.durationMs ?? 0) }
                        if summed > 0 { resolvedDuration = summed }
                    }
                }

                let displayRole = resolveCleanRole(lane.role, index: idx)
                let cleanPromptPreview = lane.promptPreview.map(sanitizeInternalIds).flatMap { $0.isEmpty ? nil : $0 }

                turnLanes.append(
                    SubagentLaneViewModel(
                        subagentId: lane.subagentId,
                        turnIndex: turnIndex,
                        parentCallId: lane.parentCallId,
                        displayRole: displayRole,
                        agentType: lane.agentType,
                        model: lane.model,
                        status: resolvedStatus,
                        promptPreview: cleanPromptPreview,
                        prompt: lane.prompt,
                        summaryPreview: lane.summaryPreview,
                        finalReport: lane.finalReport,
                        workspaceUris: lane.workspaceUris,
                        startedAt: lane.startedAt,
                        completedAt: lane.completedAt,
                        durationMs: resolvedDuration,
                        stepCount: stepCount,
                        successCount: successCount,
                        errorCount: errorCount,
                        highErrorRate: highError,
                        errorGroups: errorGroups,
                        currentAction: lane.currentAction,
                        thinkingPreview: lane.thinkingPreview,
                        usage: lane.usage
                    )
                )
            }
            if !turnLanes.isEmpty {
                result[turnIndex] = turnLanes
            }
        }
        return result
    }

    public static func buildTraceItems(
        from events: [SessionEvent],
        onlyErrors: Bool = false
    ) -> [SubagentTraceItem] {
        if onlyErrors {
            let allSteps = pairToolSteps(from: events)
            let filtered = allSteps.filter(\.isError)
            return clusterRepeatedErrors(in: filtered, collapseNonAdjacent: true)
        }

        // Preserve chronological interleaving of `subagent_thought`, `subagent_message`, and
        // tool call/result bursts (clustering adjacent repeated tool errors within each burst).
        let sortedEvents = events.sorted { $0.seq < $1.seq }
        var output: [SubagentTraceItem] = []
        var pendingToolEvents: [SessionEvent] = []

        func flushToolBurst() {
            guard !pendingToolEvents.isEmpty else { return }
            let steps = pairToolSteps(from: pendingToolEvents)
            output.append(contentsOf: clusterRepeatedErrors(in: steps, collapseNonAdjacent: false))
            pendingToolEvents.removeAll(keepingCapacity: true)
        }

        for ev in sortedEvents {
            switch ev.kind {
            case "subagent_thought":
                flushToolBurst()
                let text = (ev.payload["text"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { continue }
                let thoughtId = (ev.eventId?.isEmpty == false) ? ev.eventId! : "thought-\(ev.seq)"
                output.append(
                    .thought(
                        SubagentThoughtItem(
                            id: thoughtId,
                            seq: ev.seq,
                            text: text,
                            stepIndex: ev.payload["stepIndex"]?.intValue,
                            createdAt: ev.createdAt
                        )
                    )
                )
            case "subagent_message":
                flushToolBurst()
                let text = (ev.payload["text"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { continue }
                let messageId = (ev.eventId?.isEmpty == false) ? ev.eventId! : "message-\(ev.seq)"
                output.append(
                    .message(
                        SubagentMessageItem(
                            id: messageId,
                            seq: ev.seq,
                            text: text,
                            isFinalReport: ev.payload["isFinalReport"]?.boolValue == true,
                            stepIndex: ev.payload["stepIndex"]?.intValue,
                            createdAt: ev.createdAt
                        )
                    )
                )
            case "tool_call", "tool_result", "tool_start", "tool_end":
                pendingToolEvents.append(ev)
            default:
                continue
            }
        }
        flushToolBurst()
        return output
    }

    public static func normalizeErrorToolName(_ rawToolName: String) -> String {
        let trimmed = rawToolName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "tool" }
        let hasNewline = trimmed.contains("\n") || trimmed.contains("\r")
        let singleLine = trimmed
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        let lower = singleLine.lowercased()

        if singleLine.range(of: #"^(?:file|read)\s+\S+"#, options: [.regularExpression, .caseInsensitive]) != nil ||
            singleLine.range(of: #"^(?:read_file|view_file|view_file_outline|view_code_item|file_read|readfile)$"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return "read_file"
        }

        if singleLine.range(of: #"^(?:edit|write)\s+\S+"#, options: [.regularExpression, .caseInsensitive]) != nil ||
            singleLine.range(of: #"^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|create_file|apply_patch|editfile|writefile)$"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return "write_file"
        }

        if hasNewline ||
            singleLine.range(of: #"^run\s+(?:command|bash|shell)\b"#, options: [.regularExpression, .caseInsensitive]) != nil ||
            singleLine.range(of: #"^(?:run_command|run_shell_command|bash|shell|sh|zsh|exec|execute|terminal)$"#, options: [.regularExpression, .caseInsensitive]) != nil ||
            singleLine.range(of: #"^(?:cd|git|pnpm|npm|yarn|npx|python3?|node|cargo|ls|cat|rg|grep|find|curl|wget|mkdir|rm|cp|mv|sed|awk)\s+"#, options: [.regularExpression, .caseInsensitive]) != nil ||
            singleLine.range(of: #"(?:&&|\|\||;\s*\w|\|\s*\w)"#, options: .regularExpression) != nil ||
            (singleLine.range(of: #"^run\s+\S+\s+\S+"#, options: [.regularExpression, .caseInsensitive]) != nil &&
             !lower.hasPrefix("run invoke_subagent") && !lower.hasPrefix("run manage_subagents")) {
            return "run_command"
        }

        return String(singleLine.prefix(64))
    }

    public static func clusterRepeatedErrors(
        in steps: [SubagentTraceStep],
        collapseNonAdjacent: Bool = false
    ) -> [SubagentTraceItem] {
        guard !steps.isEmpty else { return [] }
        if collapseNonAdjacent {
            var groups: [String: (toolName: String, sample: String, steps: [SubagentTraceStep], firstIdx: Int)] = [:]
            var order: [String] = []
            for (idx, step) in steps.enumerated() where step.isError {
                let info = normalizedErrorInfo(for: step)
                if var existing = groups[info.key] {
                    existing.steps.append(step)
                    groups[info.key] = existing
                } else {
                    groups[info.key] = (info.toolName, info.sample, [step], idx)
                    order.append(info.key)
                }
            }
            return order.compactMap { sig -> SubagentTraceItem? in
                guard let g = groups[sig] else { return nil }
                if g.steps.count == 1, let only = g.steps.first {
                    return .step(only)
                }
                return .errorCluster(
                    SubagentErrorCluster(
                        id: "\(g.firstIdx)-\(sig)",
                        signature: sig,
                        toolName: g.toolName,
                        sampleMessage: g.sample,
                        count: g.steps.count,
                        steps: g.steps
                    )
                )
            }
        }

        var items: [SubagentTraceItem] = []
        var i = 0
        while i < steps.count {
            let step = steps[i]
            if !step.isError {
                items.append(.step(step))
                i += 1
                continue
            }
            let info = normalizedErrorInfo(for: step)
            var run: [SubagentTraceStep] = [step]
            var j = i + 1
            while j < steps.count {
                let next = steps[j]
                guard next.isError else { break }
                let nextInfo = normalizedErrorInfo(for: next)
                guard nextInfo.key == info.key else { break }
                run.append(next)
                j += 1
            }
            if run.count >= 2 {
                items.append(
                    .errorCluster(
                        SubagentErrorCluster(
                            id: "\(i)-\(info.key)",
                            signature: info.key,
                            toolName: info.toolName,
                            sampleMessage: info.sample,
                            count: run.count,
                            steps: run
                        )
                    )
                )
            } else {
                items.append(.step(step))
            }
            i = j
        }
        return items
    }

    public static func formatDurationHuman(_ durationMs: Int64) -> String {
        guard durationMs > 0 else { return "0s" }
        if durationMs < 1_000 { return "\(durationMs)ms" }
        let totalSeconds = Int(durationMs / 1_000)
        if totalSeconds < 60 { return "\(totalSeconds)s" }
        let minutes = totalSeconds / 60
        let seconds = totalSeconds % 60
        if minutes < 60 {
            return seconds > 0 ? "\(minutes)m \(seconds)s" : "\(minutes)m"
        }
        let hours = minutes / 60
        let remMin = minutes % 60
        return remMin > 0 ? "\(hours)h \(remMin)m" : "\(hours)h"
    }

    public static func formatTokenCompact(_ tokens: Int) -> String {
        if tokens >= 1_000_000 {
            return String(format: "%.1fM", Double(tokens) / 1_000_000.0)
        }
        if tokens >= 1_000 {
            return String(format: "%.1fk", Double(tokens) / 1_000.0)
        }
        return "\(tokens)"
    }

    // MARK: - Private Helpers

    private static func pairToolSteps(from events: [SessionEvent]) -> [SubagentTraceStep] {
        var order: [String] = []
        var byKey: [String: SubagentTraceStep] = [:]

        for ev in events {
            guard ev.kind == "tool_call" || ev.kind == "tool_result" || ev.kind == "tool_start" || ev.kind == "tool_end" else {
                continue
            }
            let p = ev.payload
            let callId = p["callId"]?.stringValue ?? p["toolCallId"]?.stringValue
            let name = p["name"]?.stringValue ?? p["toolName"]?.stringValue ?? "tool"
            let key = callId ?? "\(name)-\(ev.seq)"

            if ev.kind == "tool_call" || ev.kind == "tool_start" {
                let inputVal = p["input"] ?? p["arguments"] ?? p["args"]
                let detail = inputVal?["path"]?.stringValue
                    ?? inputVal?["file_path"]?.stringValue
                    ?? inputVal?["command"]?.stringValue
                    ?? inputVal?["CommandLine"]?.stringValue
                    ?? inputVal?["query"]?.stringValue
                    ?? p["summary"]?.stringValue
                let step = SubagentTraceStep(
                    id: key,
                    callId: callId,
                    toolName: name,
                    detail: detail,
                    inputText: renderJSONValue(inputVal),
                    outputText: nil,
                    durationMs: nil,
                    isRunning: true,
                    isError: false,
                    createdAt: ev.createdAt
                )
                if byKey[key] == nil { order.append(key) }
                byKey[key] = step
            } else {
                let targetKey: String
                if let callId, byKey[callId] != nil {
                    targetKey = callId
                } else if let match = order.last(where: { byKey[$0]?.toolName == name && byKey[$0]?.isRunning == true }) {
                    targetKey = match
                } else {
                    targetKey = key
                }
                let existing = byKey[targetKey]
                let fallbackInputVal = p["input"] ?? p["arguments"] ?? p["args"]
                let fallbackDetail = fallbackInputVal?["path"]?.stringValue
                    ?? fallbackInputVal?["Path"]?.stringValue
                    ?? fallbackInputVal?["file_path"]?.stringValue
                    ?? fallbackInputVal?["command"]?.stringValue
                    ?? fallbackInputVal?["CommandLine"]?.stringValue
                    ?? fallbackInputVal?["query"]?.stringValue
                    ?? p["summary"]?.stringValue
                let outVal = p["output"] ?? p["result"] ?? p["error"]
                let isErr = (p["isError"]?.boolValue == true)
                    || (p["ok"]?.boolValue == false)
                    || (p["error"]?.stringValue != nil)
                let updated = SubagentTraceStep(
                    id: targetKey,
                    callId: callId ?? existing?.callId,
                    toolName: existing?.toolName ?? name,
                    detail: existing?.detail ?? fallbackDetail,
                    inputText: existing?.inputText ?? renderJSONValue(fallbackInputVal),
                    outputText: renderJSONValue(outVal),
                    durationMs: int64Value(p["durationMs"]),
                    isRunning: false,
                    isError: isErr,
                    createdAt: existing?.createdAt ?? ev.createdAt
                )
                if byKey[targetKey] == nil { order.append(targetKey) }
                byKey[targetKey] = updated
            }
        }
        return order.compactMap { byKey[$0] }
    }

    private static func computeLocalStepStats(_ steps: [SubagentTraceStep]) -> (
        stepCount: Int,
        errorCount: Int,
        maxConsecutiveErrors: Int,
        errorGroups: [SubagentErrorGroup]
    ) {
        var errorCount = 0
        var curConsec = 0
        var maxConsec = 0
        var groupMap: [String: (toolName: String, sample: String, count: Int)] = [:]

        for s in steps {
            if s.isError {
                errorCount += 1
                curConsec += 1
                maxConsec = max(maxConsec, curConsec)
                let info = normalizedErrorInfo(for: s)
                if var existing = groupMap[info.key] {
                    existing.count += 1
                    groupMap[info.key] = existing
                } else {
                    groupMap[info.key] = (info.toolName, info.sample, 1)
                }
            } else {
                curConsec = 0
            }
        }

        let groups = groupMap
            .map { SubagentErrorGroup(key: $0.key, toolName: $0.value.toolName, count: $0.value.count, sampleMessage: $0.value.sample) }
            .sorted { $0.count > $1.count }

        return (steps.count, errorCount, maxConsec, groups)
    }

    private static func normalizedErrorInfo(for step: SubagentTraceStep) -> (key: String, toolName: String, sample: String) {
        let raw = (step.outputText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let firstLine = raw
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first(where: { !$0.isEmpty }) ?? ""
        let sample = String(firstLine.prefix(100))
        let lower = sample.lowercased()

        let normalized: String
        if lower.contains("enoent") || lower.contains("no such file") || lower.contains("file does not exist") || lower.contains("path does not exist") {
            normalized = "file does not exist"
        } else if lower.contains("eacces") || lower.contains("eperm") || lower.contains("permission denied") {
            normalized = "permission denied"
        } else if lower.contains("timed out") || lower.contains("timeout") {
            normalized = "timeout"
        } else {
            var cleaned = lower
            cleaned = cleaned.replacingOccurrences(of: #"(?:/[a-z0-9._-]+){2,}"#, with: "<path>", options: .regularExpression)
            cleaned = cleaned.replacingOccurrences(of: #"\b\d+\b"#, with: "<n>", options: .regularExpression)
            cleaned = cleaned.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            normalized = String(cleaned.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        }
        let normTool = normalizeErrorToolName(step.toolName)
        let key = normalized.isEmpty ? "\(normTool): error" : "\(normTool): \(normalized)"
        return (key, normTool, sample.isEmpty ? "执行失败" : sample)
    }

    private static func int64Value(_ value: JSONValue?) -> Int64? {
        guard case .number(let n) = value else { return nil }
        return Int64(n)
    }

    private static func parseErrorGroups(_ value: JSONValue?) -> [SubagentErrorGroup] {
        guard let arr = value?.arrayValue else { return [] }
        return arr.compactMap { item in
            guard let key = item["key"]?.stringValue, !key.isEmpty,
                  let count = item["count"]?.intValue, count > 0 else {
                return nil
            }
            return SubagentErrorGroup(
                key: key,
                toolName: item["toolName"]?.stringValue,
                count: count,
                sampleMessage: item["sampleMessage"]?.stringValue
            )
        }
    }

    private static func parseUsage(_ value: JSONValue?) -> SubagentUsageMetrics? {
        guard let obj = value?.objectValue else { return nil }
        let input = obj["inputTokens"]?.intValue
        let output = obj["outputTokens"]?.intValue
        let cached = obj["cachedTokens"]?.intValue
        guard input != nil || output != nil || cached != nil else { return nil }
        return SubagentUsageMetrics(inputTokens: input, outputTokens: output, cachedTokens: cached)
    }

    private static func renderJSONValue(_ value: JSONValue?) -> String? {
        guard let value else { return nil }
        switch value {
        case .string(let s):
            return s
        case .null:
            return nil
        default:
            guard let data = try? JSONEncoder().encode(value),
                  let text = String(data: data, encoding: .utf8) else {
                return nil
            }
            return text
        }
    }
}
