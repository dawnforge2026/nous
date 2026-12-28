import Foundation

// MARK: - Child Report Parser, Heartbeat Folding & Safe Markdown Truncation

public struct ChildReportMeta: Sendable, Equatable {
    public let branchName: String?
    public let checkpointOid: String?
    public let filesChangedCount: Int?
    public let artifactIds: [String]
    public let docSlugsWritten: [String]
    public let tokensUsed: Int?
    public let durationSeconds: Double?

    public init(
        branchName: String? = nil,
        checkpointOid: String? = nil,
        filesChangedCount: Int? = nil,
        artifactIds: [String] = [],
        docSlugsWritten: [String] = [],
        tokensUsed: Int? = nil,
        durationSeconds: Double? = nil
    ) {
        self.branchName = branchName
        self.checkpointOid = checkpointOid
        self.filesChangedCount = filesChangedCount
        self.artifactIds = artifactIds
        self.docSlugsWritten = docSlugsWritten
        self.tokensUsed = tokensUsed
        self.durationSeconds = durationSeconds
    }
}

public struct ChildReportItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let botName: String
    public let childSessionId: String?
    public let status: String?
    public let batchId: String?
    public let meta: ChildReportMeta?
    public let finalBody: String
    public let heartbeats: [String]
    public let externalDelegation: ExternalDelegationEnvelope?
    public let createdAt: Int64?

    public init(
        id: String,
        botName: String,
        childSessionId: String? = nil,
        status: String? = nil,
        batchId: String? = nil,
        meta: ChildReportMeta? = nil,
        finalBody: String,
        heartbeats: [String] = [],
        externalDelegation: ExternalDelegationEnvelope? = nil,
        createdAt: Int64? = nil
    ) {
        self.id = id
        self.botName = botName
        self.childSessionId = childSessionId
        self.status = status
        self.batchId = batchId
        self.meta = meta
        self.finalBody = finalBody
        self.heartbeats = heartbeats
        self.externalDelegation = externalDelegation
        self.createdAt = createdAt
    }
}

public struct ParsedChildReportBatch: Sendable, Equatable {
    public let batchOverride: BatchOverrideEnvelope?
    public let reports: [ChildReportItem]

    public init(batchOverride: BatchOverrideEnvelope? = nil, reports: [ChildReportItem]) {
        self.batchOverride = batchOverride
        self.reports = reports
    }
}

/// Parses structured `child_report` events (preferring `event.payload["reports"]` first,
/// falling back to `[CHILD_REPORT from ...]` + `Meta: ...` and `[EXTERNAL_DELEGATION_UPDATE]`),
/// folds heartbeat progress lines, and groups consecutive reports by child session.
public enum ChildReportParser {
    private static let heartbeatStatuses: Set<String> = [
        "progress", "heartbeat", "running", "working", "status_update", "pending", "in_progress",
    ]
    private static let chineseProgressMaxLen = 120

    public static func isHeartbeatStatus(_ status: String?) -> Bool {
        guard let status else { return false }
        return heartbeatStatuses.contains(status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    /// Reads structured `event.payload["reports"]?.arrayValue` first, then falls back to text parsing.
    public static func parse(event: SessionEvent) -> ParsedChildReportBatch {
        let rawText = event.textContent ?? ""
        let leadingOverride = extractLeadingBatchOverride(from: rawText).override

        if let structuredReports = event.payload["reports"]?.arrayValue, !structuredReports.isEmpty {
            var items: [ChildReportItem] = []
            for (idx, itemJson) in structuredReports.enumerated() {
                let botName = itemJson["botName"]?.stringValue
                    ?? itemJson["fromBotName"]?.stringValue
                    ?? "子 Bot"
                let childSessionId = itemJson["childSessionId"]?.stringValue
                let status = itemJson["status"]?.stringValue
                let batchId = itemJson["batchId"]?.stringValue
                let rawBody = itemJson["summaryText"]?.stringValue
                    ?? itemJson["summary"]?.stringValue
                    ?? itemJson["body"]?.stringValue
                    ?? ""
                let meta = parseMetaJson(itemJson["meta"])
                let ext = SystemTurnEnvelopeParser.parseExternalDelegationUpdate(rawBody)
                let extracted = ext == nil
                    ? extractBodyHeartbeats(rawBody)
                    : (finalBody: rawBody, heartbeats: [])

                items.append(
                    ChildReportItem(
                        id: "\(event.id)-\(childSessionId ?? String(idx))",
                        botName: botName,
                        childSessionId: childSessionId,
                        status: ext?.status ?? status,
                        batchId: batchId,
                        meta: meta,
                        finalBody: extracted.finalBody,
                        heartbeats: extracted.heartbeats,
                        externalDelegation: ext,
                        createdAt: event.createdAt
                    )
                )
            }
            return ParsedChildReportBatch(
                batchOverride: leadingOverride,
                reports: groupConsecutiveReports(items)
            )
        }

        let fallbackBot = event.payload["fromBotName"]?.stringValue
            ?? event.payload["botName"]?.stringValue
        return parse(
            rawText: rawText,
            eventId: event.id,
            fallbackBotName: fallbackBot,
            createdAt: event.createdAt
        )
    }

    public static func parse(
        rawText: String,
        eventId: String = "cr",
        fallbackBotName: String? = nil,
        createdAt: Int64? = nil
    ) -> ParsedChildReportBatch {
        let normalized = rawText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else {
            return ParsedChildReportBatch(batchOverride: nil, reports: [])
        }

        let (batchOverride, remainingAfterOverride) = extractLeadingBatchOverride(from: normalized)
        let working = remainingAfterOverride.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !working.isEmpty else {
            return ParsedChildReportBatch(batchOverride: batchOverride, reports: [])
        }

        // Direct `[EXTERNAL_DELEGATION_UPDATE]` without `[CHILD_REPORT ...]` wrapper
        if let ext = SystemTurnEnvelopeParser.parseExternalDelegationUpdate(working) {
            let botName = ext.targetBot ?? fallbackBotName ?? "远端 Bot"
            let item = ChildReportItem(
                id: "\(eventId)-ext",
                botName: botName,
                childSessionId: ext.batchItems.first?.remoteSessionId,
                status: ext.status,
                meta: ext.branch.map { ChildReportMeta(branchName: $0) },
                finalBody: ext.summary ?? working,
                heartbeats: [],
                externalDelegation: ext,
                createdAt: createdAt
            )
            return ParsedChildReportBatch(batchOverride: batchOverride, reports: [item])
        }

        // Single or multiple `[CHILD_REPORT from <botName> (session=..., status=...)]` blocks
        guard let regex = try? NSRegularExpression(
            pattern: #"(?m)^\[CHILD_REPORT\s+from\s+"#,
            options: [.caseInsensitive]
        ) else {
            return ParsedChildReportBatch(batchOverride: batchOverride, reports: [])
        }
        let ns = working as NSString
        let starts = regex.matches(in: working, range: NSRange(location: 0, length: ns.length))
        guard !starts.isEmpty else {
            if let fallbackBotName {
                let extracted = extractBodyHeartbeats(working)
                let item = ChildReportItem(
                    id: "\(eventId)-0",
                    botName: fallbackBotName,
                    finalBody: extracted.finalBody,
                    heartbeats: extracted.heartbeats,
                    createdAt: createdAt
                )
                return ParsedChildReportBatch(batchOverride: batchOverride, reports: [item])
            }
            return ParsedChildReportBatch(batchOverride: batchOverride, reports: [])
        }

        var items: [ChildReportItem] = []
        for idx in 0..<starts.count {
            let startLoc = starts[idx].range.location
            let endLoc = (idx + 1 < starts.count) ? starts[idx + 1].range.location : ns.length
            let block = ns.substring(with: NSRange(location: startLoc, length: endLoc - startLoc))
                .trimmingCharacters(in: .whitespacesAndNewlines)

            guard let headerCaps = captureGroups(
                #"^\[CHILD_REPORT\s+from\s+([^\(\]]+?)(?:\s*\(([^)]*)\))?\]\s*\n?([\s\S]*)$"#,
                in: block,
                options: [.caseInsensitive]
            ) else {
                continue
            }

            let botName = headerCaps[1].trimmingCharacters(in: .whitespaces)
            let parenMeta = headerCaps[2]
            var body = headerCaps[3].trimmingCharacters(in: .whitespacesAndNewlines)

            let childSessionId = firstGroup(#"session\s*=\s*([^\s,)]+)"#, in: parenMeta, options: [.caseInsensitive])
            let status = firstGroup(#"status\s*=\s*([^\s,)]+)"#, in: parenMeta, options: [.caseInsensitive])
            let batchId = firstGroup(#"batch\s*=\s*([^\s,)]+)"#, in: parenMeta, options: [.caseInsensitive])

            // Parse optional `Meta: branch=... | checkpoint=... | ...` header line
            var parsedMeta: ChildReportMeta?
            let bodyLines = body.components(separatedBy: "\n")
            if let firstBodyLine = bodyLines.first,
               firstBodyLine.trimmingCharacters(in: .whitespaces).hasPrefix("Meta:") {
                parsedMeta = parseMetaHeaderLine(firstBodyLine)
                body = bodyLines.dropFirst().joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            }

            let ext = SystemTurnEnvelopeParser.parseExternalDelegationUpdate(body)
            let extracted = ext == nil
                ? extractBodyHeartbeats(body)
                : (finalBody: body, heartbeats: [])

            items.append(
                ChildReportItem(
                    id: "\(eventId)-\(childSessionId ?? String(idx))-\(idx)",
                    botName: botName.isEmpty ? "子 Bot" : botName,
                    childSessionId: childSessionId,
                    status: ext?.status ?? status,
                    batchId: batchId,
                    meta: parsedMeta,
                    finalBody: extracted.finalBody,
                    heartbeats: extracted.heartbeats,
                    externalDelegation: ext,
                    createdAt: createdAt
                )
            )
        }

        return ParsedChildReportBatch(
            batchOverride: batchOverride,
            reports: groupConsecutiveReports(items)
        )
    }

    // MARK: - Heartbeat Extraction & Consecutive Grouping (1:1 Parity with apps/web/src/components/conversation/helpers.ts)

    public static func extractBodyHeartbeats(_ body: String) -> (finalBody: String, heartbeats: [String]) {
        let normalized = body
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return ("", []) }

        let rawLines = normalized.components(separatedBy: "\n")
        var heartbeats: [String] = []
        var pass1Lines: [String] = []
        var inCodeFence = false
        var openFenceChar: Character?
        var openFenceLen = 0
        var inHeartbeatSection = false

        for line in rawLines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let fence = leadingFenceMarker(trimmed) {
                if !inCodeFence {
                    inCodeFence = true
                    openFenceChar = fence.char
                    openFenceLen = fence.count
                } else if fence.char == openFenceChar && fence.count >= openFenceLen && trimmed == String(repeating: fence.char, count: fence.count) {
                    inCodeFence = false
                    openFenceChar = nil
                    openFenceLen = 0
                }
            }

            if !inCodeFence {
                if matchesPattern(#"^#{1,4}\s*(?:过程心跳|心跳日志|过程日志|中间进度|progress\s+log)"#, in: trimmed, options: [.caseInsensitive]) {
                    inHeartbeatSection = true
                    continue
                }
                if inHeartbeatSection && matchesPattern(#"^#{1,4}\s+"#, in: trimmed) {
                    inHeartbeatSection = false
                }
                if inHeartbeatSection {
                    if !trimmed.isEmpty { heartbeats.append(trimmed) }
                    continue
                }
                if isExplicitHeartbeatLine(trimmed) {
                    heartbeats.append(trimmed)
                    continue
                }
            }
            pass1Lines.append(line)
        }

        // Pass 2: Partition into fence-aware blocks & fold Chinese progress blocks before later conclusions
        struct BodyBlock {
            var lines: [String]
            var isCodeFence: Bool
            var isHeading: Bool
        }
        var blocks: [BodyBlock] = []
        var currLines: [String] = []
        var currIsCode = false
        var blockFenceChar: Character?
        var blockFenceLen = 0

        func flushBlock() {
            guard !currLines.isEmpty else { return }
            let firstNonEmpty = currLines.first(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty })?.trimmingCharacters(in: .whitespaces) ?? ""
            let isHeading = !currIsCode && matchesPattern(#"^#{1,6}\s+"#, in: firstNonEmpty)
            blocks.append(BodyBlock(lines: currLines, isCodeFence: currIsCode, isHeading: isHeading))
            currLines = []
            currIsCode = false
        }

        for line in pass1Lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let fChar = blockFenceChar {
                currLines.append(line)
                if let close = leadingFenceMarker(trimmed),
                   close.char == fChar && close.count >= blockFenceLen && trimmed == String(repeating: fChar, count: close.count) {
                    blockFenceChar = nil
                    blockFenceLen = 0
                    flushBlock()
                }
                continue
            }

            if let open = leadingFenceMarker(trimmed) {
                flushBlock()
                currIsCode = true
                blockFenceChar = open.char
                blockFenceLen = open.count
                currLines.append(line)
                continue
            }

            if trimmed.isEmpty || matchesPattern(#"^[-*_]{3,}$"#, in: trimmed) {
                flushBlock()
                continue
            }

            if matchesPattern(#"^#{1,6}\s+"#, in: trimmed) {
                flushBlock()
                currLines.append(line)
                continue
            }

            currLines.append(line)
        }
        flushBlock()

        var keptBlocks: [BodyBlock] = []
        var seenHeading = false

        for i in 0..<blocks.count {
            let block = blocks[i]
            let hasFollowingBlock = i < blocks.count - 1
            let nonEmptyLines = block.lines.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }

            if !block.isCodeFence && !block.isHeading && !seenHeading && !nonEmptyLines.isEmpty {
                let allAreProgress = nonEmptyLines.allSatisfy { isChineseProgressLine($0) }
                if allAreProgress {
                    if hasFollowingBlock {
                        for l in nonEmptyLines {
                            heartbeats.append(l.trimmingCharacters(in: .whitespaces))
                        }
                        continue
                    }
                    if nonEmptyLines.count > 1 {
                        for j in 0..<(nonEmptyLines.count - 1) {
                            heartbeats.append(nonEmptyLines[j].trimmingCharacters(in: .whitespaces))
                        }
                        keptBlocks.append(BodyBlock(lines: [nonEmptyLines[nonEmptyLines.count - 1]], isCodeFence: false, isHeading: false))
                        continue
                    }
                } else if hasFollowingBlock
                            && nonEmptyLines.count <= 3
                            && isChineseProgressLine(nonEmptyLines[0])
                            && nonEmptyLines.allSatisfy({ $0.trimmingCharacters(in: .whitespaces).count < chineseProgressMaxLen }) {
                    heartbeats.append(nonEmptyLines.map { $0.trimmingCharacters(in: .whitespaces) }.joined(separator: " "))
                    continue
                } else {
                    var leadCount = 0
                    while leadCount < block.lines.count && isChineseProgressLine(block.lines[leadCount]) {
                        leadCount += 1
                    }
                    if leadCount > 0 && leadCount < block.lines.count {
                        for j in 0..<leadCount {
                            heartbeats.append(block.lines[j].trimmingCharacters(in: .whitespaces))
                        }
                        let tailLines = Array(block.lines[leadCount...])
                        let firstTail = tailLines.first(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty })?.trimmingCharacters(in: .whitespaces) ?? ""
                        let tailIsHeading = matchesPattern(#"^#{1,6}\s+"#, in: firstTail)
                        if tailIsHeading { seenHeading = true }
                        keptBlocks.append(BodyBlock(lines: tailLines, isCodeFence: false, isHeading: tailIsHeading))
                        continue
                    }
                }
            }

            if block.isHeading {
                seenHeading = true
            }
            keptBlocks.append(block)
        }

        let finalBody = keptBlocks
            .map { $0.lines.joined(separator: "\n") }
            .joined(separator: "\n\n")
            .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        if finalBody.isEmpty && !heartbeats.isEmpty {
            let last = heartbeats.removeLast()
            return (last, heartbeats)
        }
        return (finalBody, heartbeats)
    }

    public static func groupConsecutiveReports(_ reports: [ChildReportItem]) -> [ChildReportItem] {
        struct MutableGroup {
            var id: String
            var botName: String
            var childSessionId: String?
            var status: String?
            var batchId: String?
            var meta: ChildReportMeta?
            var finalBody: String
            var hasFinal: Bool
            var heartbeats: [String]
            var externalDelegation: ExternalDelegationEnvelope?
            var createdAt: Int64?
        }

        var groups: [String: MutableGroup] = [:]
        var order: [String] = []

        for rep in reports {
            let key = rep.childSessionId.map { "sess:\($0)" } ?? "bot:\(rep.botName)"
            let isHeartbeat = isHeartbeatStatus(rep.status)

            if var existing = groups[key] {
                if !isHeartbeat {
                    if existing.hasFinal && !existing.finalBody.isEmpty {
                        existing.heartbeats.append(existing.finalBody)
                    }
                    existing.finalBody = rep.finalBody
                    existing.hasFinal = !rep.finalBody.isEmpty
                    existing.heartbeats.append(contentsOf: rep.heartbeats)
                    existing.status = rep.status ?? existing.status
                    existing.id = rep.id
                    existing.meta = rep.meta ?? existing.meta
                    existing.batchId = rep.batchId ?? existing.batchId
                    existing.externalDelegation = rep.externalDelegation ?? existing.externalDelegation
                    existing.createdAt = rep.createdAt ?? existing.createdAt
                } else {
                    existing.heartbeats.append(contentsOf: rep.heartbeats)
                    if !rep.finalBody.isEmpty {
                        existing.heartbeats.append(rep.finalBody)
                    }
                    if existing.status == nil, let st = rep.status {
                        existing.status = st
                    }
                }
                groups[key] = existing
            } else {
                order.append(key)
                var initialHeartbeats = rep.heartbeats
                if isHeartbeat && !rep.finalBody.isEmpty {
                    initialHeartbeats.append(rep.finalBody)
                }
                groups[key] = MutableGroup(
                    id: rep.id,
                    botName: rep.botName,
                    childSessionId: rep.childSessionId,
                    status: rep.status,
                    batchId: rep.batchId,
                    meta: rep.meta,
                    finalBody: isHeartbeat ? "" : rep.finalBody,
                    hasFinal: !isHeartbeat && !rep.finalBody.isEmpty,
                    heartbeats: initialHeartbeats,
                    externalDelegation: rep.externalDelegation,
                    createdAt: rep.createdAt
                )
            }
        }

        return order.compactMap { key -> ChildReportItem? in
            guard var g = groups[key] else { return nil }
            if g.finalBody.isEmpty && !g.heartbeats.isEmpty {
                g.finalBody = g.heartbeats.removeLast()
            }
            return ChildReportItem(
                id: g.id,
                botName: g.botName,
                childSessionId: g.childSessionId,
                status: g.status,
                batchId: g.batchId,
                meta: g.meta,
                finalBody: g.finalBody,
                heartbeats: g.heartbeats,
                externalDelegation: g.externalDelegation,
                createdAt: g.createdAt
            )
        }
    }

    public static func truncateMarkdownSafely(
        _ md: String,
        maxChars: Int = 640,
        maxLines: Int = 12
    ) -> (preview: String, truncated: Bool) {
        let normalized = md
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return ("", false) }

        let allLines = normalized.components(separatedBy: "\n")
        if normalized.count <= maxChars && allLines.count <= maxLines {
            return (normalized, false)
        }

        var kept: [String] = []
        var charCount = 0
        var openFenceMarker: String?

        for line in allLines {
            if kept.count >= maxLines || (charCount > 0 && charCount + line.count + 1 > maxChars) {
                if kept.isEmpty {
                    var slice = String(line.prefix(maxChars))
                    let puncts = ["。", "！", "？", "；", ". "]
                    var bestIdx: String.Index?
                    let threshold = Int(Double(maxChars) * 0.45)
                    for p in puncts {
                        if let r = slice.range(of: p, options: .backwards) {
                            let dist = slice.distance(from: slice.startIndex, to: r.lowerBound)
                            if dist >= threshold {
                                if bestIdx == nil || r.upperBound > bestIdx! {
                                    bestIdx = r.upperBound
                                }
                            }
                        }
                    }
                    if let idx = bestIdx {
                        slice = String(slice[..<idx])
                    } else if let sp = slice.lastIndex(of: " "),
                              slice.distance(from: slice.startIndex, to: sp) >= Int(Double(maxChars) * 0.6) {
                        slice = String(slice[..<sp])
                    }
                    if slice.filter({ $0 == "`" }).count % 2 == 1, let lastTick = slice.lastIndex(of: "`") {
                        slice = String(slice[..<lastTick])
                    }
                    kept.append(slice.trimmingCharacters(in: .whitespaces))
                }
                break
            }

            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let fence = leadingFenceMarker(trimmed) {
                let marker = String(repeating: fence.char, count: fence.count)
                if openFenceMarker == nil {
                    openFenceMarker = marker
                } else if let open = openFenceMarker, trimmed.hasPrefix(String(repeating: open.first!, count: 3)) {
                    openFenceMarker = nil
                }
            }

            kept.append(line)
            charCount += line.count + 1
        }

        while kept.count > 1 {
            let last = kept[kept.count - 1].trimmingCharacters(in: .whitespaces)
            if last.isEmpty || matchesPattern(#"^#{1,6}\s*$"#, in: last) {
                kept.removeLast()
            } else if leadingFenceMarker(last) != nil && openFenceMarker != nil {
                kept.removeLast()
                openFenceMarker = nil
            } else {
                break
            }
        }

        var preview = kept.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if let open = openFenceMarker {
            preview += "\n\(open)"
        } else {
            let tailLine = preview.components(separatedBy: "\n").last ?? preview
            if tailLine.filter({ $0 == "`" }).count % 2 == 1, let lastTick = preview.lastIndex(of: "`") {
                preview = String(preview[..<lastTick]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }

        return (preview, true)
    }

    // MARK: - Internal Helpers

    private static func extractLeadingBatchOverride(from text: String) -> (override: BatchOverrideEnvelope?, remaining: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.uppercased().hasPrefix("[BATCH_OVERRIDE") else {
            return (nil, text)
        }
        // Split before the first `[CHILD_REPORT` or `[EXTERNAL_DELEGATION_UPDATE]` if present
        if let regex = try? NSRegularExpression(
            pattern: #"(?m)^(?:\[CHILD_REPORT\s+from\s+|\[EXTERNAL_DELEGATION_UPDATE\])"#,
            options: [.caseInsensitive]
        ),
           let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
           let range = Range(match.range, in: trimmed) {
            let overrideChunk = String(trimmed[..<range.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            let rest = String(trimmed[range.lowerBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            let parsed = SystemTurnEnvelopeParser.parseBatchOverride(overrideChunk, rawText: overrideChunk)
            return (parsed, rest)
        }
        let parsed = SystemTurnEnvelopeParser.parseBatchOverride(trimmed, rawText: trimmed)
        return (parsed, parsed == nil ? text : "")
    }

    private static func parseMetaJson(_ json: JSONValue?) -> ChildReportMeta? {
        guard let obj = json?.objectValue else { return nil }
        let branch = obj["branchName"]?.stringValue
        let oid = obj["checkpointOid"]?.stringValue
        let files = obj["filesChangedCount"]?.intValue
        let artifacts = obj["artifactIds"]?.arrayValue?.compactMap(\.stringValue) ?? []
        let docs = obj["docSlugsWritten"]?.arrayValue?.compactMap(\.stringValue) ?? []
        let tokens = obj["tokensUsed"]?.intValue
        let durationSec: Double? = {
            if case .number(let ms) = obj["durationMs"] { return ms / 1000.0 }
            return nil
        }()
        if branch == nil && oid == nil && files == nil && artifacts.isEmpty && docs.isEmpty && tokens == nil && durationSec == nil {
            return nil
        }
        return ChildReportMeta(
            branchName: branch,
            checkpointOid: oid,
            filesChangedCount: files,
            artifactIds: artifacts,
            docSlugsWritten: docs,
            tokensUsed: tokens,
            durationSeconds: durationSec
        )
    }

    private static func parseMetaHeaderLine(_ line: String) -> ChildReportMeta? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("Meta:") else { return nil }
        let rest = String(trimmed.dropFirst("Meta:".count)).trimmingCharacters(in: .whitespaces)
        let segments = rest.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }

        var branch: String?
        var oid: String?
        var filesChanged: Int?
        var artifactIds: [String] = []
        var docSlugs: [String] = []
        var tokensUsed: Int?
        var durationSeconds: Double?

        for seg in segments {
            if seg.hasPrefix("branch=") {
                branch = String(seg.dropFirst("branch=".count))
            } else if seg.hasPrefix("checkpoint=") {
                let raw = String(seg.dropFirst("checkpoint=".count))
                if let caps = captureGroups(#"^([^\s(]+)(?:\s*\((\d+)\s*files?\))?$"#, in: raw, options: [.caseInsensitive]) {
                    oid = caps[1]
                    if caps.count > 2, !caps[2].isEmpty {
                        filesChanged = Int(caps[2])
                    }
                } else {
                    oid = raw
                }
            } else if seg.hasPrefix("filesChanged=") {
                filesChanged = Int(seg.dropFirst("filesChanged=".count))
            } else if seg.hasPrefix("artifacts=") {
                artifactIds = String(seg.dropFirst("artifacts=".count))
                    .components(separatedBy: ",")
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                    .filter { !$0.isEmpty }
            } else if seg.hasPrefix("docs=") {
                docSlugs = String(seg.dropFirst("docs=".count))
                    .components(separatedBy: ",")
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                    .filter { !$0.isEmpty }
            } else if seg.hasPrefix("tokens=") {
                tokensUsed = Int(seg.dropFirst("tokens=".count))
            } else if seg.hasPrefix("duration=") {
                let raw = String(seg.dropFirst("duration=".count)).replacingOccurrences(of: "s", with: "")
                durationSeconds = Double(raw)
            }
        }

        return ChildReportMeta(
            branchName: branch,
            checkpointOid: oid,
            filesChangedCount: filesChanged,
            artifactIds: artifactIds,
            docSlugsWritten: docSlugs,
            tokensUsed: tokensUsed,
            durationSeconds: durationSeconds
        )
    }

    private static func isExplicitHeartbeatLine(_ trimmed: String) -> Bool {
        matchesPattern(
            #"^(?:[-*]\s*)?(?:\[(?:进度|心跳|progress|heartbeat|状态更新|中间汇报)\]|\[\d{2}:\d{2}(?::\d{2})?\]\s*(?:进度|心跳|状态|正在|已耗时)|(?:进度更新|过程心跳|心跳日志)\s*[:：]|(?:⏱|⏳)\s*)"#,
            in: trimmed,
            options: [.caseInsensitive]
        )
    }

    private static func isChineseProgressLine(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, trimmed.count < chineseProgressMaxLen else { return false }
        return matchesPattern(
            #"^\s*(?:[-*]\s*)?(?:正在|已开始|等待|拉取中|编译中|执行中|排查中|同步中|检查中)"#,
            in: line
        )
    }

    private static func leadingFenceMarker(_ trimmed: String) -> (char: Character, count: Int)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        var count = 0
        for ch in trimmed {
            if ch == first { count += 1 } else { break }
        }
        return count >= 3 ? (first, count) : nil
    }

    private static func matchesPattern(
        _ pattern: String,
        in text: String,
        options: NSRegularExpression.Options = []
    ) -> Bool {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return false }
        return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    private static func firstGroup(
        _ pattern: String,
        in text: String,
        options: NSRegularExpression.Options = []
    ) -> String? {
        guard let groups = captureGroups(pattern, in: text, options: options), groups.count > 1 else {
            return nil
        }
        return groups[1].isEmpty ? nil : groups[1]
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
            if r.location == NSNotFound {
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
