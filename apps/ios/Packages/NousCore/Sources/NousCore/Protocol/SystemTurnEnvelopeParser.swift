import Foundation

// MARK: - Structured System Turn Envelopes (1:1 Parity with apps/web/src/lib/system-turn-envelopes.ts)

public struct ScheduledWakeupEnvelope: Sendable, Equatable {
    public let id: String
    public let title: String
    public let scheduledAt: String?
    public let firedAt: String?
    public let promptBody: String
    public let rawAttributes: [String: String]
    public let rawText: String

    public init(
        id: String,
        title: String,
        scheduledAt: String? = nil,
        firedAt: String? = nil,
        promptBody: String,
        rawAttributes: [String: String] = [:],
        rawText: String
    ) {
        self.id = id
        self.title = title
        self.scheduledAt = scheduledAt
        self.firedAt = firedAt
        self.promptBody = promptBody
        self.rawAttributes = rawAttributes
        self.rawText = rawText
    }
}

public struct LifecycleReportEnvelope: Sendable, Equatable {
    public let operationId: String
    public let action: String
    public let status: String
    public let fromVersion: String?
    public let toVersion: String?
    public let profile: String?
    public let ref: String?
    public let sourceKind: String?
    public let onlineNodesCount: Int?
    public let totalNodesCount: Int?
    public let nodes: [String]
    public let rollback: String?
    public let summaryBody: String?
    public let logPath: String?
    public let rawLog: String?
    public let rawText: String

    public init(
        operationId: String,
        action: String,
        status: String,
        fromVersion: String? = nil,
        toVersion: String? = nil,
        profile: String? = nil,
        ref: String? = nil,
        sourceKind: String? = nil,
        onlineNodesCount: Int? = nil,
        totalNodesCount: Int? = nil,
        nodes: [String] = [],
        rollback: String? = nil,
        summaryBody: String? = nil,
        logPath: String? = nil,
        rawLog: String? = nil,
        rawText: String
    ) {
        self.operationId = operationId
        self.action = action
        self.status = status
        self.fromVersion = fromVersion
        self.toVersion = toVersion
        self.profile = profile
        self.ref = ref
        self.sourceKind = sourceKind
        self.onlineNodesCount = onlineNodesCount
        self.totalNodesCount = totalNodesCount
        self.nodes = nodes
        self.rollback = rollback
        self.summaryBody = summaryBody
        self.logPath = logPath
        self.rawLog = rawLog
        self.rawText = rawText
    }
}

public struct DecisionAnsweredOption: Sendable, Equatable, Identifiable {
    public var id: String { optionId ?? label }
    public let label: String
    public let optionId: String?

    public init(label: String, optionId: String? = nil) {
        self.label = label
        self.optionId = optionId
    }
}

public struct DecisionAnsweredEnvelope: Sendable, Equatable {
    public let decisionId: String
    public let title: String
    public let answeredBy: String?
    public let question: String
    public let selectedOptions: [DecisionAnsweredOption]
    public let customAnswer: String?
    public let rawText: String

    public init(
        decisionId: String,
        title: String,
        answeredBy: String? = nil,
        question: String,
        selectedOptions: [DecisionAnsweredOption] = [],
        customAnswer: String? = nil,
        rawText: String
    ) {
        self.decisionId = decisionId
        self.title = title
        self.answeredBy = answeredBy
        self.question = question
        self.selectedOptions = selectedOptions
        self.customAnswer = customAnswer
        self.rawText = rawText
    }
}

public struct BrowserTakeoverEnvelope: Sendable, Equatable {
    public enum Outcome: String, Sendable, Equatable {
        case completed
        case cancelled
    }

    public let outcome: Outcome
    public let takeoverId: String
    public let node: String
    public let profile: String
    public let lease: String?
    public let reacquiredLease: Bool
    public let resolvedUrl: String?
    public let ssoStatus: String?
    public let note: String?
    public let rawPrompt: String

    public init(
        outcome: Outcome,
        takeoverId: String,
        node: String,
        profile: String,
        lease: String? = nil,
        reacquiredLease: Bool = false,
        resolvedUrl: String? = nil,
        ssoStatus: String? = nil,
        note: String? = nil,
        rawPrompt: String
    ) {
        self.outcome = outcome
        self.takeoverId = takeoverId
        self.node = node
        self.profile = profile
        self.lease = lease
        self.reacquiredLease = reacquiredLease
        self.resolvedUrl = resolvedUrl
        self.ssoStatus = ssoStatus
        self.note = note
        self.rawPrompt = rawPrompt
    }
}

public struct ExternalDelegationItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let externalDelegationId: String?
    public let status: String
    public let targetHub: String?
    public let targetBot: String?
    public let title: String?
    public let remoteSessionId: String?
    public let stepCount: Int?
    public let branch: String?
    public let prUrl: String?
    public let remoteHubUrl: String?
    public let summary: String?

    public init(
        id: String? = nil,
        externalDelegationId: String? = nil,
        status: String,
        targetHub: String? = nil,
        targetBot: String? = nil,
        title: String? = nil,
        remoteSessionId: String? = nil,
        stepCount: Int? = nil,
        branch: String? = nil,
        prUrl: String? = nil,
        remoteHubUrl: String? = nil,
        summary: String? = nil
    ) {
        self.externalDelegationId = externalDelegationId
        self.status = status
        self.targetHub = targetHub
        self.targetBot = targetBot
        self.title = title
        self.remoteSessionId = remoteSessionId
        self.stepCount = stepCount
        self.branch = branch
        self.prUrl = prUrl
        self.remoteHubUrl = remoteHubUrl
        self.summary = summary
        self.id = id
            ?? externalDelegationId
            ?? remoteSessionId
            ?? "\(targetHub ?? "hub"):\(targetBot ?? "bot"):\(title ?? status)"
    }
}

public struct ExternalDelegationEnvelope: Sendable, Equatable {
    public enum Mode: String, Sendable, Equatable {
        case single
        case batch
        case minimal
    }

    public let mode: Mode
    public let batchKey: String?
    public let completedCount: Int?
    public let failedCount: Int?
    public let cancelledCount: Int?
    public let totalCount: Int?
    public let title: String?
    public let targetHub: String?
    public let targetBot: String?
    public let status: String?
    public let stepCount: Int?
    public let branch: String?
    public let prUrl: String?
    public let remoteHubUrl: String?
    public let summary: String?
    public let batchItems: [ExternalDelegationItem]
    public let rawText: String

    public init(
        mode: Mode,
        batchKey: String? = nil,
        completedCount: Int? = nil,
        failedCount: Int? = nil,
        cancelledCount: Int? = nil,
        totalCount: Int? = nil,
        title: String? = nil,
        targetHub: String? = nil,
        targetBot: String? = nil,
        status: String? = nil,
        stepCount: Int? = nil,
        branch: String? = nil,
        prUrl: String? = nil,
        remoteHubUrl: String? = nil,
        summary: String? = nil,
        batchItems: [ExternalDelegationItem] = [],
        rawText: String
    ) {
        self.mode = mode
        self.batchKey = batchKey
        self.completedCount = completedCount
        self.failedCount = failedCount
        self.cancelledCount = cancelledCount
        self.totalCount = totalCount
        self.title = title
        self.targetHub = targetHub
        self.targetBot = targetBot
        self.status = status
        self.stepCount = stepCount
        self.branch = branch
        self.prUrl = prUrl
        self.remoteHubUrl = remoteHubUrl
        self.summary = summary
        self.batchItems = batchItems
        self.rawText = rawText
    }
}

public struct BatchOverrideEnvelope: Sendable, Equatable {
    public let batchId: String
    public let completedCount: Int
    public let expectedCount: Int
    public let remainingUncompleted: [String]
    public let note: String
    public let rawText: String

    public init(
        batchId: String,
        completedCount: Int,
        expectedCount: Int,
        remainingUncompleted: [String] = [],
        note: String,
        rawText: String
    ) {
        self.batchId = batchId
        self.completedCount = completedCount
        self.expectedCount = expectedCount
        self.remainingUncompleted = remainingUncompleted
        self.note = note
        self.rawText = rawText
    }
}

public struct GenericSystemEnvelope: Sendable, Equatable {
    public enum Category: String, Sendable, Equatable {
        case cron
        case system
    }

    public let category: Category
    public let tag: String
    public let attributes: [String: String]
    public let body: String
    public let rawText: String

    public init(
        category: Category,
        tag: String,
        attributes: [String: String] = [:],
        body: String,
        rawText: String
    ) {
        self.category = category
        self.tag = tag
        self.attributes = attributes
        self.body = body
        self.rawText = rawText
    }
}

public enum SystemTurnEnvelope: Sendable, Equatable {
    case scheduledWakeup(ScheduledWakeupEnvelope)
    case lifecycleReport(LifecycleReportEnvelope)
    case decisionAnswered(DecisionAnsweredEnvelope)
    case browserTakeover(BrowserTakeoverEnvelope)
    case externalDelegation(ExternalDelegationEnvelope)
    case batchOverride(BatchOverrideEnvelope)
    case genericSystem(GenericSystemEnvelope)

    public var rawText: String {
        switch self {
        case .scheduledWakeup(let e): return e.rawText
        case .lifecycleReport(let e): return e.rawText
        case .decisionAnswered(let e): return e.rawText
        case .browserTakeover(let e): return e.rawPrompt
        case .externalDelegation(let e): return e.rawText
        case .batchOverride(let e): return e.rawText
        case .genericSystem(let e): return e.rawText
        }
    }
}

/// Parses all built-in Hub-injected synthetic `user_msg` / `child_report` envelopes into
/// strongly-typed structures so iOS renders Calm Precision cards instead of raw user bubbles.
public enum SystemTurnEnvelopeParser {
    public static func parse(_ rawText: String) -> SystemTurnEnvelope? {
        guard !rawText.isEmpty else { return nil }
        let cleaned = stripLeadingControlTags(rawText)
        guard cleaned.hasPrefix("[") else { return nil }

        let upperHead = String(cleaned.prefix(40)).uppercased()
        if upperHead.hasPrefix("[LIFECYCLE_REPORT") {
            return parseLifecycleReport(cleaned, rawText: rawText).map { .lifecycleReport($0) }
        }
        if upperHead.hasPrefix("[SCHEDULED_WAKEUP") {
            return parseScheduledWakeup(cleaned, rawText: rawText).map { .scheduledWakeup($0) }
        }
        if upperHead.hasPrefix("[DECISION_ANSWERED") {
            return parseDecisionAnswered(cleaned, rawText: rawText).map { .decisionAnswered($0) }
        }
        if upperHead.hasPrefix("[BROWSER_TAKEOVER_COMPLETED") || upperHead.hasPrefix("[BROWSER_TAKEOVER_CANCELLED") {
            return parseBrowserTakeover(cleaned, rawText: rawText).map { .browserTakeover($0) }
        }
        if upperHead.hasPrefix("[EXTERNAL_DELEGATION_UPDATE]") {
            return parseExternalDelegationUpdate(cleaned, rawText: rawText).map { .externalDelegation($0) }
        }
        if upperHead.hasPrefix("[BATCH_OVERRIDE") {
            return parseBatchOverride(cleaned, rawText: rawText).map { .batchOverride($0) }
        }
        return parseGenericCronOrSystemEnvelope(cleaned, rawText: rawText).map { .genericSystem($0) }
    }

    public static func isSyntheticSystemTurn(_ rawText: String) -> Bool {
        parse(rawText) != nil
    }

    /// Parses `[EXTERNAL_DELEGATION_UPDATE]` payloads (single, batch, or minimal) from either
    /// `user_msg` or `child_report` bodies.
    public static func parseExternalDelegationUpdate(
        _ rawBody: String,
        rawText: String? = nil
    ) -> ExternalDelegationEnvelope? {
        let original = rawText ?? rawBody
        let normalized = rawBody
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard let tagRange = firstMatchRange(#"^\[EXTERNAL_DELEGATION_UPDATE\]\s*"#, in: normalized, options: [.caseInsensitive]) else {
            return nil
        }

        let withoutTag = String(normalized[tagRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        if withoutTag.isEmpty || matchesFull(#"^External delegation status updated\.?$"#, in: withoutTag, options: [.caseInsensitive]) {
            return ExternalDelegationEnvelope(
                mode: .minimal,
                rawText: original
            )
        }

        let lines = withoutTag.components(separatedBy: "\n")
        let firstLine = lines.first?.trimmingCharacters(in: .whitespaces) ?? ""

        // Batch format: External delegation batch "<batchKey>" reached terminal state (2/2 completed, 0 failed, 0 cancelled):
        if let batchCaps = captureGroups(
            #"^External delegation batch "([^"]+)" reached terminal state \((\d+)\/(\d+) completed,\s*(\d+) failed,\s*(\d+) cancelled\):?$"#,
            in: firstLine,
            options: [.caseInsensitive]
        ) {
            var items: [ExternalDelegationItem] = []
            for idx in 1..<lines.count {
                let rawLine = lines[idx]
                if let itemCaps = captureGroups(
                    #"^\s*\d+\.\s*\[([^\]]+)\]\s*([^/]+?)\s*\/\s*(.+?)\s+(?:—|–|--|-)\s+(.+?)\s*\(([^)]*)\)\s*$"#,
                    in: rawLine
                ) {
                    let meta = itemCaps[5]
                    let extId = firstGroup(#"\bid=([^,)\s]+)"#, in: meta, options: [.caseInsensitive])
                    let remoteSession = firstGroup(#"\bremoteSession=([^,)\s]+)"#, in: meta, options: [.caseInsensitive])
                    let steps = firstGroup(#"\bsteps=(\d+)"#, in: meta, options: [.caseInsensitive]).flatMap(Int.init)
                    let branch = firstGroup(#"\bbranch=([^,)]+)"#, in: meta, options: [.caseInsensitive])?.trimmingCharacters(in: .whitespaces)
                    let pr = firstGroup(#"\bpr=([^,)\s]+)"#, in: meta, options: [.caseInsensitive])
                    items.append(
                        ExternalDelegationItem(
                            id: extId ?? remoteSession ?? "batch-\(items.count)",
                            externalDelegationId: extId,
                            status: itemCaps[1].trimmingCharacters(in: .whitespaces),
                            targetHub: itemCaps[2].trimmingCharacters(in: .whitespaces),
                            targetBot: itemCaps[3].trimmingCharacters(in: .whitespaces),
                            title: itemCaps[4].trimmingCharacters(in: .whitespaces),
                            remoteSessionId: remoteSession,
                            stepCount: steps,
                            branch: branch,
                            prUrl: pr,
                            summary: nil
                        )
                    )
                    continue
                }

                if let summaryCaps = captureGroups(#"^\s*Summary:\s*(.*)$"#, in: rawLine, options: [.caseInsensitive]),
                   let last = items.last {
                    let extra = summaryCaps[1].trimmingCharacters(in: .whitespaces)
                    let merged = last.summary.map { $0.isEmpty ? extra : "\($0)\n\(extra)" } ?? extra
                    items[items.count - 1] = ExternalDelegationItem(
                        id: last.id,
                        externalDelegationId: last.externalDelegationId,
                        status: last.status,
                        targetHub: last.targetHub,
                        targetBot: last.targetBot,
                        title: last.title,
                        remoteSessionId: last.remoteSessionId,
                        stepCount: last.stepCount,
                        branch: last.branch,
                        prUrl: last.prUrl,
                        remoteHubUrl: last.remoteHubUrl,
                        summary: merged
                    )
                } else if let last = items.last, let existingSummary = last.summary, !existingSummary.isEmpty {
                    let trimmedLine = rawLine.trimmingCharacters(in: .whitespaces)
                    if !trimmedLine.isEmpty {
                        items[items.count - 1] = ExternalDelegationItem(
                            id: last.id,
                            externalDelegationId: last.externalDelegationId,
                            status: last.status,
                            targetHub: last.targetHub,
                            targetBot: last.targetBot,
                            title: last.title,
                            remoteSessionId: last.remoteSessionId,
                            stepCount: last.stepCount,
                            branch: last.branch,
                            prUrl: last.prUrl,
                            remoteHubUrl: last.remoteHubUrl,
                            summary: "\(existingSummary)\n\(trimmedLine)"
                        )
                    }
                }
            }

            let completedCount = Int(batchCaps[2])
            let totalCount = Int(batchCaps[3])
            let failedCount = Int(batchCaps[4])
            let cancelledCount = Int(batchCaps[5])
            return ExternalDelegationEnvelope(
                mode: .batch,
                batchKey: batchCaps[1].trimmingCharacters(in: .whitespaces),
                completedCount: completedCount,
                failedCount: failedCount,
                cancelledCount: cancelledCount,
                totalCount: totalCount,
                title: batchCaps[1].trimmingCharacters(in: .whitespaces),
                status: (failedCount ?? 0) > 0 ? "failed" : "completed",
                batchItems: items,
                rawText: original
            )
        }

        // Single format
        var extId: String?
        var status = "completed"
        var targetHub: String?
        var targetBot: String?
        var title: String?
        var remoteSessionId: String?
        var stepCount: Int?
        var branch: String?
        var prUrl: String?
        var remoteHubUrl: String?
        var bodyStartIdx = 0

        if let singleCaps = captureGroups(
            #"^External delegation "([^"]+)" on "([^"]+)" \(bot=([^,)]+),\s*remoteSession=([^)]+)\) finished with status "([^"]+)"\.?$"#,
            in: firstLine,
            options: [.caseInsensitive]
        ) {
            title = singleCaps[1].trimmingCharacters(in: .whitespaces)
            targetHub = singleCaps[2].trimmingCharacters(in: .whitespaces)
            targetBot = singleCaps[3].trimmingCharacters(in: .whitespaces)
            remoteSessionId = singleCaps[4].trimmingCharacters(in: .whitespaces)
            status = singleCaps[5].trimmingCharacters(in: .whitespaces)
            bodyStartIdx = 1
        }

        var collectingSummary = false
        var summaryLines: [String] = []
        for idx in bodyStartIdx..<lines.count {
            let line = lines[idx]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if !collectingSummary {
                if let kvCaps = captureGroups(
                    #"^-\s*(externalDelegationId|status|stepCount|branch|prUrl|remoteHubUrl|summary)\s*:\s*(.*)$"#,
                    in: trimmed,
                    options: [.caseInsensitive]
                ) {
                    let key = kvCaps[1].lowercased()
                    let val = kvCaps[2].trimmingCharacters(in: .whitespaces)
                    switch key {
                    case "externaldelegationid":
                        if !val.isEmpty { extId = val }
                    case "status":
                        if !val.isEmpty { status = val }
                    case "stepcount":
                        if let n = Int(val) { stepCount = n }
                    case "branch":
                        if !val.isEmpty { branch = val }
                    case "prurl":
                        if !val.isEmpty { prUrl = val }
                    case "remotehuburl":
                        if !val.isEmpty { remoteHubUrl = val }
                    case "summary":
                        collectingSummary = true
                        if !val.isEmpty { summaryLines.append(val) }
                    default:
                        break
                    }
                    continue
                }
                if !trimmed.isEmpty {
                    summaryLines.append(line)
                }
            } else {
                summaryLines.append(line)
            }
        }

        let joinedSummary = summaryLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let summaryVal = joinedSummary.isEmpty ? nil : joinedSummary

        let item = ExternalDelegationItem(
            externalDelegationId: extId,
            status: status,
            targetHub: targetHub,
            targetBot: targetBot,
            title: title,
            remoteSessionId: remoteSessionId,
            stepCount: stepCount,
            branch: branch,
            prUrl: prUrl,
            remoteHubUrl: remoteHubUrl,
            summary: summaryVal
        )

        return ExternalDelegationEnvelope(
            mode: .single,
            title: title,
            targetHub: targetHub,
            targetBot: targetBot,
            status: status,
            stepCount: stepCount,
            branch: branch,
            prUrl: prUrl,
            remoteHubUrl: remoteHubUrl,
            summary: summaryVal,
            batchItems: [item],
            rawText: original
        )
    }

    public static func formatIsoToLocalDisplay(_ iso: String?) -> String {
        guard let iso, !iso.isEmpty else { return "" }
        let isoFrac = ISO8601DateFormatter()
        isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let isoBasic = ISO8601DateFormatter()
        isoBasic.formatOptions = [.withInternetDateTime]
        guard let date = isoFrac.date(from: iso) ?? isoBasic.date(from: iso) else {
            return iso
        }
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.timeZone = .current
        fmt.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return fmt.string(from: date)
    }

    // MARK: - Specific Envelope Parsers

    static func parseHeaderAttrs(_ attrStr: String) -> [String: String] {
        var attrs: [String: String] = [:]
        guard let regex = try? NSRegularExpression(pattern: #"([a-zA-Z0-9_.-]+)=("(?:\\.|[^"\\])*"|\S+)"#) else {
            return attrs
        }
        let ns = attrStr as NSString
        let matches = regex.matches(in: attrStr, range: NSRange(location: 0, length: ns.length))
        for m in matches where m.numberOfRanges >= 3 {
            let key = ns.substring(with: m.range(at: 1))
            var rawVal = ns.substring(with: m.range(at: 2))
            if rawVal.hasPrefix("\"") && rawVal.hasSuffix("\"") && rawVal.count >= 2 {
                if let data = rawVal.data(using: .utf8),
                   let decoded = try? JSONDecoder().decode(String.self, from: data) {
                    rawVal = decoded
                } else {
                    rawVal = String(rawVal.dropFirst().dropLast())
                }
            }
            attrs[key] = rawVal
        }
        return attrs
    }

    static func stripLeadingControlTags(_ rawText: String) -> String {
        var working = rawText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        for _ in 0..<4 {
            guard let range = firstMatchRange(#"^\[(?:TIER|turn):[^\]]+\]\s*"#, in: working, options: [.caseInsensitive]) else {
                break
            }
            working = String(working[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return working
    }

    private static func splitBracketHeader(_ text: String) -> (headerInside: String, body: String)? {
        guard text.hasPrefix("["), let closeIdx = text.firstIndex(of: "]") else { return nil }
        let inside = String(text[text.index(after: text.startIndex)..<closeIdx])
        let after = text[text.index(after: closeIdx)...]
        let trimmedLeadingSpace = after.drop(while: { $0 == " " || $0 == "\t" })
        if trimmedLeadingSpace.isEmpty {
            return (inside, "")
        }
        guard trimmedLeadingSpace.first == "\n" else {
            return nil
        }
        let body = String(trimmedLeadingSpace.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
        return (inside, body)
    }

    private static func parseScheduledWakeup(_ text: String, rawText: String) -> ScheduledWakeupEnvelope? {
        guard let (inside, body) = splitBracketHeader(text),
              let tagRange = firstMatchRange(#"^SCHEDULED_WAKEUP\b"#, in: inside, options: [.caseInsensitive]) else {
            return nil
        }
        let attrStr = String(inside[tagRange.upperBound...])
        let attrs = parseHeaderAttrs(attrStr)
        let title = attrs["title"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        return ScheduledWakeupEnvelope(
            id: attrs["id"] ?? "",
            title: (title?.isEmpty == false ? title! : "定时唤醒任务"),
            scheduledAt: attrs["scheduledAt"],
            firedAt: attrs["firedAt"],
            promptBody: body,
            rawAttributes: attrs,
            rawText: rawText
        )
    }

    private static func parseLifecycleReport(_ text: String, rawText: String) -> LifecycleReportEnvelope? {
        guard let (inside, body) = splitBracketHeader(text),
              let tagRange = firstMatchRange(#"^LIFECYCLE_REPORT\b"#, in: inside, options: [.caseInsensitive]) else {
            return nil
        }
        let attrs = parseHeaderAttrs(String(inside[tagRange.upperBound...]))
        let lines = body.components(separatedBy: "\n")

        var profile: String?
        var fromVersion: String?
        var toVersion: String?
        var ref: String?
        var sourceKind: String?
        var rollback: String?
        var onlineNodesCount: Int?
        var totalNodesCount: Int?
        var nodes: [String] = []
        var logPath: String?

        enum Section { case header, nodes, summary, log, done }
        var section: Section = .header
        var summaryLines: [String] = []
        var logLines: [String] = []
        var inLogCodeFence = false

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if matchesPrefix(#"^Verify the running version, node status, and lifecycle outcome"#, in: trimmed, options: [.caseInsensitive]) {
                section = .done
                continue
            }

            if section == .log {
                if trimmed.hasPrefix("```") {
                    if !inLogCodeFence {
                        inLogCodeFence = true
                        continue
                    }
                    inLogCodeFence = false
                    section = .done
                    continue
                }
                logLines.append(line)
                continue
            }

            if let logCaps = captureGroups(#"^Log excerpt(?:\s*\(([^)]+)\))?:\s*$"#, in: trimmed, options: [.caseInsensitive]) {
                let p = logCaps.count > 1 ? logCaps[1].trimmingCharacters(in: .whitespaces) : ""
                if !p.isEmpty { logPath = p }
                section = .log
                continue
            }

            if matchesFull(#"^Lifecycle summary:\s*$"#, in: trimmed, options: [.caseInsensitive]) {
                section = .summary
                continue
            }

            if section == .summary {
                summaryLines.append(line)
                continue
            }

            if let p = firstGroup(#"^Profile:\s*(.+)$"#, in: trimmed, options: [.caseInsensitive]) {
                profile = p.trimmingCharacters(in: .whitespaces)
                section = .header
                continue
            }

            if let verCaps = captureGroups(
                #"^Version transition:\s*([^\s]+)\s*->\s*([^\s(]+)(?:\s*\(([^)]*)\))?"#,
                in: trimmed,
                options: [.caseInsensitive]
            ) {
                fromVersion = verCaps[1].trimmingCharacters(in: .whitespaces)
                toVersion = verCaps[2].trimmingCharacters(in: .whitespaces)
                if verCaps.count > 3 && !verCaps[3].isEmpty {
                    let meta = verCaps[3]
                    if let r = firstGroup(#"targetRef=([^,)\s]+)"#, in: meta, options: [.caseInsensitive]) {
                        ref = r.trimmingCharacters(in: .whitespaces)
                    }
                    if let s = firstGroup(#"sourceKind=([^,)\s]+)"#, in: meta, options: [.caseInsensitive]) {
                        sourceKind = s.trimmingCharacters(in: .whitespaces)
                    }
                }
                section = .header
                continue
            }

            if let rb = firstGroup(#"^Rollback status:\s*(.+)$"#, in: trimmed, options: [.caseInsensitive]) {
                rollback = rb.trimmingCharacters(in: .whitespaces)
                section = .header
                continue
            }

            if let nodesCaps = captureGroups(#"^Online nodes\s*\((\d+)\s*\/\s*(\d+)\):\s*$"#, in: trimmed, options: [.caseInsensitive]) {
                onlineNodesCount = Int(nodesCaps[1])
                totalNodesCount = Int(nodesCaps[2])
                section = .nodes
                continue
            }

            if section == .nodes {
                if trimmed.isEmpty {
                    section = .header
                } else {
                    let cleanedNode = trimmed.replacingOccurrences(of: #"^[-*]\s+"#, with: "", options: .regularExpression)
                    nodes.append(cleanedNode)
                }
            }
        }

        let summaryBody = summaryLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawLog = logLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)

        return LifecycleReportEnvelope(
            operationId: attrs["operationId"] ?? "",
            action: attrs["action"] ?? "lifecycle",
            status: attrs["status"] ?? "unknown",
            fromVersion: fromVersion,
            toVersion: toVersion,
            profile: profile,
            ref: ref,
            sourceKind: sourceKind,
            onlineNodesCount: onlineNodesCount,
            totalNodesCount: totalNodesCount,
            nodes: nodes,
            rollback: rollback,
            summaryBody: summaryBody.isEmpty ? nil : summaryBody,
            logPath: logPath,
            rawLog: rawLog.isEmpty ? nil : rawLog,
            rawText: rawText
        )
    }

    private static func parseDecisionAnswered(_ text: String, rawText: String) -> DecisionAnsweredEnvelope? {
        guard let (inside, body) = splitBracketHeader(text),
              let tagRange = firstMatchRange(#"^DECISION_ANSWERED\b"#, in: inside, options: [.caseInsensitive]) else {
            return nil
        }
        let attrs = parseHeaderAttrs(String(inside[tagRange.upperBound...]))
        let lines = body.components(separatedBy: "\n")

        var title = ""
        var question = ""
        var selectedOptions: [DecisionAnsweredOption] = []
        var customAnswerLines: [String] = []
        var answeredBy: String?
        enum Mode { case none, options, custom }
        var mode: Mode = .none

        for rawLine in lines {
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                if mode == .options { mode = .none }
                continue
            }
            if matchesFull(#"^Continue execution using the owner'?s decision above\.?$"#, in: trimmed, options: [.caseInsensitive]) {
                mode = .none
                continue
            }
            if let t = firstGroup(#"^Title:\s*(.+)$"#, in: trimmed, options: [.caseInsensitive]) {
                title = t.trimmingCharacters(in: .whitespaces)
                mode = .none
                continue
            }
            if let q = firstGroup(#"^Question:\s*(.+)$"#, in: trimmed, options: [.caseInsensitive]) {
                question = q.trimmingCharacters(in: .whitespaces)
                mode = .none
                continue
            }
            if matchesFull(#"^Selected option\(s\):\s*$"#, in: trimmed, options: [.caseInsensitive]) {
                mode = .options
                continue
            }
            if let custom = firstGroup(#"^Custom answer:\s*(.*)$"#, in: trimmed, options: [.caseInsensitive]) {
                let c = custom.trimmingCharacters(in: .whitespaces)
                if !c.isEmpty { customAnswerLines.append(c) }
                mode = .custom
                continue
            }
            if let by = firstGroup(#"^Answered by:\s*(.+)$"#, in: trimmed, options: [.caseInsensitive]) {
                answeredBy = by.trimmingCharacters(in: .whitespaces)
                mode = .none
                continue
            }
            if mode == .options, matchesPrefix(#"^[-*]\s+"#, in: trimmed) {
                let itemText = trimmed.replacingOccurrences(of: #"^[-*]\s+"#, with: "", options: .regularExpression)
                    .trimmingCharacters(in: .whitespaces)
                if let optCaps = captureGroups(#"^(.+?)\s*\(([^()]+)\)$"#, in: itemText) {
                    selectedOptions.append(
                        DecisionAnsweredOption(
                            label: optCaps[1].trimmingCharacters(in: .whitespaces),
                            optionId: optCaps[2].trimmingCharacters(in: .whitespaces)
                        )
                    )
                } else {
                    selectedOptions.append(DecisionAnsweredOption(label: itemText))
                }
                continue
            }
            if mode == .custom {
                customAnswerLines.append(trimmed)
            }
        }

        return DecisionAnsweredEnvelope(
            decisionId: attrs["decisionId"] ?? "",
            title: title.isEmpty ? "决策已确认" : title,
            answeredBy: answeredBy,
            question: question,
            selectedOptions: selectedOptions,
            customAnswer: customAnswerLines.isEmpty ? nil : customAnswerLines.joined(separator: "\n"),
            rawText: rawText
        )
    }

    private static func parseBrowserTakeover(_ text: String, rawText: String) -> BrowserTakeoverEnvelope? {
        guard let (inside, body) = splitBracketHeader(text),
              let caps = captureGroups(#"^BROWSER_TAKEOVER_(COMPLETED|CANCELLED)\b(.*)$"#, in: inside, options: [.caseInsensitive]) else {
            return nil
        }
        let outcome: BrowserTakeoverEnvelope.Outcome = caps[1].uppercased() == "COMPLETED" ? .completed : .cancelled
        let attrs = parseHeaderAttrs(caps[2])
        let lines = body.components(separatedBy: "\n")

        var lease: String? = {
            guard let l = attrs["leaseId"], !l.isEmpty, l.lowercased() != "none" else { return nil }
            return l
        }()
        var reacquiredLease = false
        var resolvedUrl: String?
        var ssoStatus: String?
        var note: String?

        for rawLine in lines {
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            if let lVal = firstGroup(#"^-\s*Lease ID:\s*(.+)$"#, in: trimmed, options: [.caseInsensitive]) {
                let val = lVal.trimmingCharacters(in: .whitespaces)
                if val.range(of: #"re-?acquired"#, options: [.regularExpression, .caseInsensitive]) != nil {
                    reacquiredLease = true
                }
                if let firstTok = val.split(whereSeparator: { $0.isWhitespace }).first.map(String.init),
                   firstTok.lowercased() != "none",
                   lease == nil {
                    lease = firstTok
                }
                continue
            }
            if let uVal = firstGroup(#"^-\s*(?:Resolved|Last)\s+URL:\s*(.+)$"#, in: trimmed, options: [.caseInsensitive]) {
                resolvedUrl = uVal.trimmingCharacters(in: .whitespaces)
                continue
            }
            if let sVal = firstGroup(#"^-\s*SSO Status:\s*(.+)$"#, in: trimmed, options: [.caseInsensitive]) {
                ssoStatus = sVal.trimmingCharacters(in: .whitespaces)
                continue
            }
            if let nVal = firstGroup(#"^-\s*Resolution Note:\s*(.+)$"#, in: trimmed, options: [.caseInsensitive]) {
                note = nVal.trimmingCharacters(in: .whitespaces)
            }
        }

        return BrowserTakeoverEnvelope(
            outcome: outcome,
            takeoverId: attrs["takeoverId"] ?? "",
            node: attrs["nodeId"] ?? attrs["node"] ?? "",
            profile: attrs["profileId"] ?? attrs["profile"] ?? "",
            lease: lease,
            reacquiredLease: reacquiredLease,
            resolvedUrl: resolvedUrl,
            ssoStatus: ssoStatus,
            note: note,
            rawPrompt: rawText
        )
    }

    static func parseBatchOverride(_ text: String, rawText: String) -> BatchOverrideEnvelope? {
        guard let (inside, body) = splitBracketHeader(text),
              let tagRange = firstMatchRange(#"^BATCH_OVERRIDE\b"#, in: inside, options: [.caseInsensitive]) else {
            return nil
        }
        let attrStr = String(inside[tagRange.upperBound...])
        let attrs = parseHeaderAttrs(attrStr)
        let batchId = attrs["batch"] ?? attrs["batchId"] ?? ""
        var completed = 0
        var expected = 0
        if let compRaw = attrs["completed"],
           let fracCaps = captureGroups(#"^(\d+)\s*/\s*(\d+)$"#, in: compRaw) {
            completed = Int(fracCaps[1]) ?? 0
            expected = Int(fracCaps[2]) ?? 0
        }

        var remaining: [String] = []
        if let remStr = firstGroup(#"remaining_uncompleted=(.+)$"#, in: attrStr, options: [.caseInsensitive]) {
            remaining = remStr
                .components(separatedBy: ",")
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty }
        }

        return BatchOverrideEnvelope(
            batchId: batchId,
            completedCount: completed,
            expectedCount: expected,
            remainingUncompleted: remaining,
            note: body,
            rawText: rawText
        )
    }

    private static func parseGenericCronOrSystemEnvelope(_ text: String, rawText: String) -> GenericSystemEnvelope? {
        guard let (inside, body) = splitBracketHeader(text),
              let caps = captureGroups(#"^(CRON_[A-Z0-9_]+|SYSTEM_[A-Z0-9_]+)(?:\s+(.*))?$"#, in: inside) else {
            return nil
        }
        let tag = caps[1]
        let attrStr = caps.count > 2 ? caps[2] : ""
        let attrs = parseHeaderAttrs(attrStr)
        return GenericSystemEnvelope(
            category: tag.hasPrefix("CRON_") ? .cron : .system,
            tag: tag,
            attributes: attrs,
            body: body,
            rawText: rawText
        )
    }

    // MARK: - Regex Helpers

    private static func firstMatchRange(
        _ pattern: String,
        in text: String,
        options: NSRegularExpression.Options = []
    ) -> Range<String.Index>? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else {
            return nil
        }
        return Range(match.range, in: text)
    }

    private static func matchesPrefix(
        _ pattern: String,
        in text: String,
        options: NSRegularExpression.Options = []
    ) -> Bool {
        firstMatchRange(pattern, in: text, options: options) != nil
    }

    private static func matchesFull(
        _ pattern: String,
        in text: String,
        options: NSRegularExpression.Options = []
    ) -> Bool {
        firstMatchRange(pattern, in: text, options: options) != nil
    }

    private static func firstGroup(
        _ pattern: String,
        in text: String,
        options: NSRegularExpression.Options = []
    ) -> String? {
        guard let groups = captureGroups(pattern, in: text, options: options), groups.count > 1 else {
            return nil
        }
        return groups[1]
    }

    private static func captureGroups(
        _ pattern: String,
        in text: String,
        options: NSRegularExpression.Options = []
    ) -> [String]? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else {
            return nil
        }
        var results: [String] = []
        for idx in 0..<match.numberOfRanges {
            let r = match.range(at: idx)
            if r.location == NSNotFound, idx > 0 {
                results.append("")
            } else if let swiftRange = Range(r, in: text) {
                results.append(String(text[swiftRange]))
            } else {
                results.append("")
            }
        }
        return results
    }
}
