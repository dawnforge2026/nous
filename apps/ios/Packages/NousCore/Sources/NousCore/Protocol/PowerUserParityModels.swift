import Foundation

// MARK: - 1. Mobile Git Worktree Diff & Checkpoints Models

public enum SessionDiffMode: String, Codable, Sendable, Equatable, CaseIterable {
    case workingTree = "working_tree"
    case vsBase = "vs_base"
    case staged = "staged"
    case unknown = "unknown"

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? ""
        self = SessionDiffMode(rawValue: raw) ?? .unknown
    }
}

public enum SessionDiffFileStatus: String, Codable, Sendable, Equatable {
    case modified = "M"
    case added = "A"
    case deleted = "D"
    case renamed = "R"
    case unknown = "?"

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = ((try? container.decode(String.self)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        switch raw {
        case "M", "MODIFIED": self = .modified
        case "A", "ADDED", "NEW": self = .added
        case "D", "DELETED", "REMOVED": self = .deleted
        case "R", "RENAMED": self = .renamed
        default: self = .unknown
        }
    }
}

public enum SessionDiffLineKind: String, Codable, Sendable, Equatable {
    case context
    case addition
    case deletion
    case hunkHeader
    case meta
}

public struct SessionDiffLine: Identifiable, Sendable, Equatable {
    public let id: String
    public let kind: SessionDiffLineKind
    public let text: String
    public let oldLineNumber: Int?
    public let newLineNumber: Int?

    public init(
        id: String,
        kind: SessionDiffLineKind,
        text: String,
        oldLineNumber: Int? = nil,
        newLineNumber: Int? = nil
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.oldLineNumber = oldLineNumber
        self.newLineNumber = newLineNumber
    }
}

public struct SessionDiffHunk: Identifiable, Sendable, Equatable {
    public let id: String
    public let header: String
    public let oldStart: Int
    public let newStart: Int
    public let lines: [SessionDiffLine]
    public let truncated: Bool

    public init(
        id: String,
        header: String,
        oldStart: Int,
        newStart: Int,
        lines: [SessionDiffLine],
        truncated: Bool = false
    ) {
        self.id = id
        self.header = header
        self.oldStart = oldStart
        self.newStart = newStart
        self.lines = lines
        self.truncated = truncated
    }

    public var quoteSnippet: String {
        let previewLines = lines.prefix(12).map(\.text).joined(separator: "\n")
        return "\(header)\n\(previewLines)"
    }
}

public struct SessionDiffFile: Codable, Sendable, Equatable, Identifiable {
    public var id: String { path }
    public let path: String
    public let oldPath: String?
    public let status: SessionDiffFileStatus
    public let addedLines: Int
    public let removedLines: Int
    public let isBinary: Bool
    public let truncated: Bool
    public let rawPatch: String
    public let hunks: [SessionDiffHunk]

    enum CodingKeys: String, CodingKey {
        case path
        case oldPath
        case status
        case addedLines
        case removedLines
        case additions
        case deletions
        case isBinary
        case binary
        case truncated
        case rawPatch
        case patch
        case diff
    }

    public init(
        path: String,
        oldPath: String? = nil,
        status: SessionDiffFileStatus = .modified,
        addedLines: Int = 0,
        removedLines: Int = 0,
        isBinary: Bool = false,
        truncated: Bool = false,
        rawPatch: String = "",
        hunks: [SessionDiffHunk]? = nil
    ) {
        self.path = path
        self.oldPath = oldPath
        self.status = status
        self.addedLines = addedLines
        self.removedLines = removedLines
        self.isBinary = isBinary
        self.truncated = truncated
        self.rawPatch = rawPatch
        if let hunks {
            self.hunks = hunks
        } else if !rawPatch.isEmpty && !isBinary {
            let parsed = UnifiedDiffParser.parseHunks(from: rawPatch, fileKey: path)
            self.hunks = parsed.hunks
        } else {
            self.hunks = []
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedPath = (try? c.decode(String.self, forKey: .path)) ?? "unknown"
        let decodedOldPath = try? c.decodeIfPresent(String.self, forKey: .oldPath)
        let decodedStatus = (try? c.decodeIfPresent(SessionDiffFileStatus.self, forKey: .status)) ?? .modified
        let decodedBinary = (try? c.decodeIfPresent(Bool.self, forKey: .isBinary))
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .binary))
            ?? false
        let patch = (try? c.decodeIfPresent(String.self, forKey: .rawPatch))
            ?? (try? c.decodeIfPresent(String.self, forKey: .patch))
            ?? (try? c.decodeIfPresent(String.self, forKey: .diff))
            ?? ""
        let parsed = (!patch.isEmpty && !decodedBinary)
            ? UnifiedDiffParser.parseHunks(from: patch, fileKey: decodedPath)
            : (hunks: [], added: 0, removed: 0, truncated: false)

        self.path = decodedPath
        self.oldPath = decodedOldPath
        self.status = decodedStatus
        self.addedLines = (try? c.decodeIfPresent(Int.self, forKey: .addedLines))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .additions))
            ?? parsed.added
        self.removedLines = (try? c.decodeIfPresent(Int.self, forKey: .removedLines))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .deletions))
            ?? parsed.removed
        self.isBinary = decodedBinary
        self.truncated = ((try? c.decodeIfPresent(Bool.self, forKey: .truncated)) ?? false) || parsed.truncated
        self.rawPatch = patch
        self.hunks = parsed.hunks
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(path, forKey: .path)
        try c.encodeIfPresent(oldPath, forKey: .oldPath)
        try c.encode(status, forKey: .status)
        try c.encode(addedLines, forKey: .addedLines)
        try c.encode(removedLines, forKey: .removedLines)
        try c.encode(isBinary, forKey: .isBinary)
        try c.encode(truncated, forKey: .truncated)
        try c.encode(rawPatch, forKey: .rawPatch)
    }

    public var quoteText: String {
        var linesOut = ["`\(path)` (\(status.rawValue), +\(addedLines)/-\(removedLines))"]
        if let firstHunk = hunks.first {
            linesOut.append("```diff")
            linesOut.append(firstHunk.quoteSnippet)
            linesOut.append("```")
        }
        return linesOut.joined(separator: "\n")
    }
}

public struct SessionDiffResponse: Codable, Sendable, Equatable {
    public let diff: String
    public let mode: SessionDiffMode
    public let baseRef: String?
    public let mergeBaseOid: String?
    public let truncated: Bool
    public let worktreePath: String?
    public let nodeId: String?
    public let files: [SessionDiffFile]

    enum CodingKeys: String, CodingKey {
        case diff
        case mode
        case baseRef
        case mergeBaseOid
        case truncated
        case worktreePath
        case nodeId
        case files
    }

    public init(
        diff: String,
        mode: SessionDiffMode = .workingTree,
        baseRef: String? = nil,
        mergeBaseOid: String? = nil,
        truncated: Bool = false,
        worktreePath: String? = nil,
        nodeId: String? = nil,
        files: [SessionDiffFile]? = nil
    ) {
        self.diff = diff
        self.mode = mode
        self.baseRef = baseRef
        self.mergeBaseOid = mergeBaseOid
        self.truncated = truncated
        self.worktreePath = worktreePath
        self.nodeId = nodeId
        self.files = files ?? UnifiedDiffParser.parseFiles(from: diff)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawDiff = (try? c.decodeIfPresent(String.self, forKey: .diff)) ?? ""
        self.diff = rawDiff
        self.mode = (try? c.decodeIfPresent(SessionDiffMode.self, forKey: .mode)) ?? .workingTree
        self.baseRef = try? c.decodeIfPresent(String.self, forKey: .baseRef)
        self.mergeBaseOid = try? c.decodeIfPresent(String.self, forKey: .mergeBaseOid)
        self.truncated = (try? c.decodeIfPresent(Bool.self, forKey: .truncated)) ?? false
        self.worktreePath = try? c.decodeIfPresent(String.self, forKey: .worktreePath)
        self.nodeId = try? c.decodeIfPresent(String.self, forKey: .nodeId)
        if let decodedFiles = try? c.decodeIfPresent([SessionDiffFile].self, forKey: .files), !decodedFiles.isEmpty {
            self.files = decodedFiles
        } else {
            self.files = UnifiedDiffParser.parseFiles(from: rawDiff)
        }
    }

    public var totalAdded: Int {
        files.reduce(0) { $0 + $1.addedLines }
    }

    public var totalRemoved: Int {
        files.reduce(0) { $0 + $1.removedLines }
    }

    public var isEmpty: Bool {
        files.isEmpty && diff.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

/// Memory-safe unified Git diff parser for mobile rendering.
/// Splits `diff --git` sections into structured `SessionDiffFile` & `SessionDiffHunk` records
/// and enforces strict per-file line and byte caps so huge diffs never exhaust iOS memory.
public enum UnifiedDiffParser {
    public static let defaultMaxLinesPerFile = 400
    public static let defaultMaxFiles = 120

    public static func parseFiles(
        from unifiedDiff: String,
        maxLinesPerFile: Int = defaultMaxLinesPerFile,
        maxFiles: Int = defaultMaxFiles
    ) -> [SessionDiffFile] {
        let trimmed = unifiedDiff.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }

        let allLines = unifiedDiff.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var sections: [[String]] = []
        var current: [String] = []

        for line in allLines {
            if line.hasPrefix("diff --git ") {
                if !current.isEmpty {
                    sections.append(current)
                    current = []
                }
                current.append(line)
            } else {
                current.append(line)
            }
        }
        if !current.isEmpty {
            sections.append(current)
        }

        var files: [SessionDiffFile] = []
        files.reserveCapacity(min(sections.count, maxFiles))

        for (index, section) in sections.prefix(maxFiles).enumerated() {
            if let file = parseSingleFile(section: section, index: index, maxLinesPerFile: maxLinesPerFile) {
                files.append(file)
            }
        }
        return files
    }

    private static func parseSingleFile(
        section: [String],
        index: Int,
        maxLinesPerFile: Int
    ) -> SessionDiffFile? {
        var oldPath: String?
        var newPath: String?
        var status: SessionDiffFileStatus = .modified
        var isBinary = false

        for line in section {
            if line.hasPrefix("diff --git ") {
                let parsedPaths = parseDiffGitHeader(line)
                if let a = parsedPaths.oldPath { oldPath = a }
                if let b = parsedPaths.newPath { newPath = b }
            } else if line.hasPrefix("new file mode ") {
                status = .added
            } else if line.hasPrefix("deleted file mode ") {
                status = .deleted
            } else if line.hasPrefix("rename from ") {
                status = .renamed
                oldPath = String(line.dropFirst("rename from ".count)).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("rename to ") {
                status = .renamed
                newPath = String(line.dropFirst("rename to ".count)).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("--- ") {
                let raw = stripPrefixPath(String(line.dropFirst(4)))
                if raw == "/dev/null" {
                    status = .added
                } else if !raw.isEmpty {
                    oldPath = raw
                }
            } else if line.hasPrefix("+++ ") {
                let raw = stripPrefixPath(String(line.dropFirst(4)))
                if raw == "/dev/null" {
                    status = .deleted
                } else if !raw.isEmpty {
                    newPath = raw
                }
            } else if line.hasPrefix("Binary files ") || line == "GIT binary patch" {
                isBinary = true
            } else if line.hasPrefix("@@ ") {
                break
            }
        }

        let resolvedPath: String
        if status == .deleted {
            resolvedPath = oldPath ?? newPath ?? "file-\(index + 1)"
        } else {
            resolvedPath = newPath ?? oldPath ?? "file-\(index + 1)"
        }

        // Skip leading preamble noise that isn't a file diff
        let hasDiffSignal = section.contains {
            $0.hasPrefix("diff --git ") || $0.hasPrefix("@@ ") || $0.hasPrefix("+++ ") || $0.hasPrefix("Binary files ")
        }
        guard hasDiffSignal else { return nil }

        let rawPatch = section.joined(separator: "\n")
        if isBinary {
            return SessionDiffFile(
                path: resolvedPath,
                oldPath: status == .renamed ? oldPath : nil,
                status: status,
                addedLines: 0,
                removedLines: 0,
                isBinary: true,
                truncated: false,
                rawPatch: String(rawPatch.prefix(2048)),
                hunks: []
            )
        }

        let parsed = parseHunks(from: rawPatch, fileKey: resolvedPath, maxLinesPerFile: maxLinesPerFile)
        return SessionDiffFile(
            path: resolvedPath,
            oldPath: status == .renamed ? oldPath : nil,
            status: status,
            addedLines: parsed.added,
            removedLines: parsed.removed,
            isBinary: false,
            truncated: parsed.truncated,
            rawPatch: parsed.truncated ? String(rawPatch.prefix(32_768)) : rawPatch,
            hunks: parsed.hunks
        )
    }

    public static func parseHunks(
        from rawPatch: String,
        fileKey: String,
        maxLinesPerFile: Int = defaultMaxLinesPerFile
    ) -> (hunks: [SessionDiffHunk], added: Int, removed: Int, truncated: Bool) {
        let lines = rawPatch.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var hunks: [SessionDiffHunk] = []
        var totalAdded = 0
        var totalRemoved = 0
        var renderedLineCount = 0
        var truncated = false

        var currentHeader: String?
        var currentOldStart = 1
        var currentNewStart = 1
        var oldCursor = 1
        var newCursor = 1
        var currentLines: [SessionDiffLine] = []
        var currentHunkTruncated = false

        func flushHunk() {
            guard let header = currentHeader else { return }
            let hunkId = "\(fileKey)#h\(hunks.count)"
            hunks.append(
                SessionDiffHunk(
                    id: hunkId,
                    header: header,
                    oldStart: currentOldStart,
                    newStart: currentNewStart,
                    lines: currentLines,
                    truncated: currentHunkTruncated
                )
            )
            currentHeader = nil
            currentLines = []
            currentHunkTruncated = false
        }

        for line in lines {
            if line.hasPrefix("@@ ") {
                flushHunk()
                let starts = parseHunkStarts(line)
                currentHeader = line
                currentOldStart = starts.oldStart
                currentNewStart = starts.newStart
                oldCursor = starts.oldStart
                newCursor = starts.newStart
                continue
            }

            guard currentHeader != nil else { continue }

            // Always count additions/deletions accurately even if rendered lines are capped
            if line.hasPrefix("+") && !line.hasPrefix("+++") {
                totalAdded += 1
                if renderedLineCount < maxLinesPerFile {
                    currentLines.append(
                        SessionDiffLine(
                            id: "\(fileKey)#h\(hunks.count)#l\(renderedLineCount)",
                            kind: .addition,
                            text: line,
                            oldLineNumber: nil,
                            newLineNumber: newCursor
                        )
                    )
                    renderedLineCount += 1
                } else {
                    truncated = true
                    currentHunkTruncated = true
                }
                newCursor += 1
            } else if line.hasPrefix("-") && !line.hasPrefix("---") {
                totalRemoved += 1
                if renderedLineCount < maxLinesPerFile {
                    currentLines.append(
                        SessionDiffLine(
                            id: "\(fileKey)#h\(hunks.count)#l\(renderedLineCount)",
                            kind: .deletion,
                            text: line,
                            oldLineNumber: oldCursor,
                            newLineNumber: nil
                        )
                    )
                    renderedLineCount += 1
                } else {
                    truncated = true
                    currentHunkTruncated = true
                }
                oldCursor += 1
            } else if line.hasPrefix("\\ No newline at end of file") {
                if renderedLineCount < maxLinesPerFile {
                    currentLines.append(
                        SessionDiffLine(
                            id: "\(fileKey)#h\(hunks.count)#l\(renderedLineCount)",
                            kind: .meta,
                            text: line
                        )
                    )
                    renderedLineCount += 1
                }
            } else {
                if renderedLineCount < maxLinesPerFile {
                    currentLines.append(
                        SessionDiffLine(
                            id: "\(fileKey)#h\(hunks.count)#l\(renderedLineCount)",
                            kind: .context,
                            text: line,
                            oldLineNumber: oldCursor,
                            newLineNumber: newCursor
                        )
                    )
                    renderedLineCount += 1
                } else {
                    truncated = true
                    currentHunkTruncated = true
                }
                oldCursor += 1
                newCursor += 1
            }
        }

        flushHunk()
        return (hunks, totalAdded, totalRemoved, truncated)
    }

    private static func parseDiffGitHeader(_ line: String) -> (oldPath: String?, newPath: String?) {
        let rest = String(line.dropFirst("diff --git ".count)).trimmingCharacters(in: .whitespaces)
        // Standard format: `a/path/one b/path/two`
        if let range = rest.range(of: " b/") {
            let left = stripPrefixPath(String(rest[..<range.lowerBound]))
            let right = stripPrefixPath(String(rest[rest.index(after: range.lowerBound)...]))
            return (left.isEmpty ? nil : left, right.isEmpty ? nil : right)
        }
        let parts = rest.split(separator: " ", maxSplits: 1).map(String.init)
        if parts.count == 2 {
            return (stripPrefixPath(parts[0]), stripPrefixPath(parts[1]))
        }
        return (nil, nil)
    }

    private static func stripPrefixPath(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("\"") && s.hasSuffix("\"") && s.count >= 2 {
            s = String(s.dropFirst().dropLast())
        }
        if s.hasPrefix("a/") || s.hasPrefix("b/") {
            s = String(s.dropFirst(2))
        }
        return s
    }

    private static func parseHunkStarts(_ header: String) -> (oldStart: Int, newStart: Int) {
        // Format: @@ -12,7 +14,9 @@ optional context
        var oldStart = 1
        var newStart = 1
        let tokens = header.split(separator: " ")
        for token in tokens {
            if token.hasPrefix("-") && token.count > 1 {
                let numPart = token.dropFirst().split(separator: ",").first ?? ""
                if let v = Int(numPart) { oldStart = max(0, v) }
            } else if token.hasPrefix("+") && token.count > 1 {
                let numPart = token.dropFirst().split(separator: ",").first ?? ""
                if let v = Int(numPart) { newStart = max(0, v) }
            }
        }
        return (oldStart, newStart)
    }
}

public struct SessionCheckpointRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(turnIndex):\(refName)" }
    public let turnIndex: Int
    public let refName: String
    public let commitOid: String?
    public let createdAt: Int64?
    public let summary: String?

    enum CodingKeys: String, CodingKey {
        case turnIndex
        case refName
        case commitOid
        case oid
        case sha
        case createdAt
        case summary
    }

    public init(
        turnIndex: Int,
        refName: String,
        commitOid: String? = nil,
        createdAt: Int64? = nil,
        summary: String? = nil
    ) {
        self.turnIndex = turnIndex
        self.refName = refName
        self.commitOid = commitOid
        self.createdAt = createdAt
        self.summary = summary
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.turnIndex = (try? c.decodeIfPresent(Int.self, forKey: .turnIndex)) ?? 0
        self.refName = (try? c.decodeIfPresent(String.self, forKey: .refName)) ?? "HEAD"
        self.commitOid = (try? c.decodeIfPresent(String.self, forKey: .commitOid))
            ?? (try? c.decodeIfPresent(String.self, forKey: .oid))
            ?? (try? c.decodeIfPresent(String.self, forKey: .sha))
        self.createdAt = try? c.decodeIfPresent(Int64.self, forKey: .createdAt)
        self.summary = try? c.decodeIfPresent(String.self, forKey: .summary)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(turnIndex, forKey: .turnIndex)
        try c.encode(refName, forKey: .refName)
        try c.encodeIfPresent(commitOid, forKey: .commitOid)
        try c.encodeIfPresent(createdAt, forKey: .createdAt)
        try c.encodeIfPresent(summary, forKey: .summary)
    }

    public var shortOid: String? {
        guard let oid = commitOid, !oid.isEmpty else { return nil }
        return String(oid.prefix(7))
    }
}

public struct SessionCheckpointsResponse: Codable, Sendable, Equatable {
    public let checkpoints: [SessionCheckpointRecord]

    public init(checkpoints: [SessionCheckpointRecord] = []) {
        self.checkpoints = checkpoints
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.checkpoints = (try? c.decodeIfPresent([SessionCheckpointRecord].self, forKey: .checkpoints)) ?? []
    }
}

public struct SessionRollbackRestoreSummary: Codable, Sendable, Equatable {
    public let skipped: Bool
    public let reason: String?
    public let restoredFiles: Int
    public let prunedCheckpoints: Int?

    public init(
        skipped: Bool = false,
        reason: String? = nil,
        restoredFiles: Int = 0,
        prunedCheckpoints: Int? = nil
    ) {
        self.skipped = skipped
        self.reason = reason
        self.restoredFiles = restoredFiles
        self.prunedCheckpoints = prunedCheckpoints
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.skipped = (try? c.decodeIfPresent(Bool.self, forKey: .skipped)) ?? false
        self.reason = try? c.decodeIfPresent(String.self, forKey: .reason)
        self.restoredFiles = (try? c.decodeIfPresent(Int.self, forKey: .restoredFiles)) ?? 0
        self.prunedCheckpoints = try? c.decodeIfPresent(Int.self, forKey: .prunedCheckpoints)
    }
}

public struct SessionRollbackResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let restored: SessionRollbackRestoreSummary?

    public init(ok: Bool = true, restored: SessionRollbackRestoreSummary? = nil) {
        self.ok = ok
        self.restored = restored
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        self.restored = try? c.decodeIfPresent(SessionRollbackRestoreSummary.self, forKey: .restored)
    }
}

// MARK: - 2. Fleet Provider Quota, Cost Budgets & CLI Versions Models

public enum ProviderQuotaStatus: String, Codable, Sendable, Equatable {
    case ok
    case passiveWaiting = "passive_waiting"
    case unavailable
    case rateLimited = "rate_limited"
    case authError = "auth_error"
    case unsupportedByNode = "unsupported_by_node"
    case offline
    case error
    case unknown

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? ""
        self = ProviderQuotaStatus(rawValue: raw) ?? .unknown
    }
}

public enum ProviderQuotaSource: String, Codable, Sendable, Equatable {
    case officialCli = "official_cli"
    case officialRpc = "official_rpc"
    case passiveSession = "passive_session"
    case manualOauth = "manual_oauth"
    case officialApi = "official_api"
    case customApi = "custom_api"
    case customCommand = "custom_command"
    case unknown

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? ""
        self = ProviderQuotaSource(rawValue: raw) ?? .unknown
    }

    public var isCustom: Bool {
        self == .customApi || self == .customCommand
    }
}

public struct ProviderQuotaWindow: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let windowMinutes: Int?
    public let usedPercent: Double?
    public let remainingPercent: Double?
    public let remainingAmount: Double?
    public let limitAmount: Double?
    public let unit: String?
    public let resetsAt: String?
    public let resetsAtMs: Int64?
    public let exhausted: Bool

    public init(
        id: String,
        label: String,
        windowMinutes: Int? = nil,
        usedPercent: Double? = nil,
        remainingPercent: Double? = nil,
        remainingAmount: Double? = nil,
        limitAmount: Double? = nil,
        unit: String? = nil,
        resetsAt: String? = nil,
        resetsAtMs: Int64? = nil,
        exhausted: Bool = false
    ) {
        self.id = id
        self.label = label
        self.windowMinutes = windowMinutes
        self.usedPercent = usedPercent
        self.remainingPercent = remainingPercent
        self.remainingAmount = remainingAmount
        self.limitAmount = limitAmount
        self.unit = unit
        self.resetsAt = resetsAt
        self.resetsAtMs = resetsAtMs
        self.exhausted = exhausted
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let lbl = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? "Window"
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? lbl
        self.label = lbl
        self.windowMinutes = try? c.decodeIfPresent(Int.self, forKey: .windowMinutes)
        self.usedPercent = try? c.decodeIfPresent(Double.self, forKey: .usedPercent)
        self.remainingPercent = try? c.decodeIfPresent(Double.self, forKey: .remainingPercent)
        self.remainingAmount = try? c.decodeIfPresent(Double.self, forKey: .remainingAmount)
        self.limitAmount = try? c.decodeIfPresent(Double.self, forKey: .limitAmount)
        self.unit = try? c.decodeIfPresent(String.self, forKey: .unit)
        self.resetsAt = try? c.decodeIfPresent(String.self, forKey: .resetsAt)
        self.resetsAtMs = try? c.decodeIfPresent(Int64.self, forKey: .resetsAtMs)
        self.exhausted = (try? c.decodeIfPresent(Bool.self, forKey: .exhausted)) ?? false
    }

    public var effectiveUsedPercent: Double? {
        if let u = usedPercent, u.isFinite {
            return min(100, max(0, u))
        }
        if let r = remainingPercent, r.isFinite {
            return min(100, max(0, 100 - r))
        }
        if let lim = limitAmount, lim > 0, let rem = remainingAmount, rem.isFinite {
            return min(100, max(0, ((lim - rem) / lim) * 100))
        }
        if exhausted {
            return 100
        }
        return nil
    }

    public var effectiveRemainingPercent: Double? {
        if let r = remainingPercent, r.isFinite {
            return min(100, max(0, r))
        }
        if let u = effectiveUsedPercent {
            return min(100, max(0, 100 - u))
        }
        return nil
    }
}

public struct ProviderQuotaBucket: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let groupName: String?
    public let window: String?
    public let remainingPercent: Double?
    public let usedPercent: Double?
    public let resetsAt: String?
    public let resetsAtMs: Int64?
    public let exhausted: Bool

    public init(
        id: String,
        name: String,
        groupName: String? = nil,
        window: String? = nil,
        remainingPercent: Double? = nil,
        usedPercent: Double? = nil,
        resetsAt: String? = nil,
        resetsAtMs: Int64? = nil,
        exhausted: Bool = false
    ) {
        self.id = id
        self.name = name
        self.groupName = groupName
        self.window = window
        self.remainingPercent = remainingPercent
        self.usedPercent = usedPercent
        self.resetsAt = resetsAt
        self.resetsAtMs = resetsAtMs
        self.exhausted = exhausted
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let nm = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? "Bucket"
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? nm
        self.name = nm
        self.groupName = try? c.decodeIfPresent(String.self, forKey: .groupName)
        self.window = try? c.decodeIfPresent(String.self, forKey: .window)
        self.remainingPercent = try? c.decodeIfPresent(Double.self, forKey: .remainingPercent)
        self.usedPercent = try? c.decodeIfPresent(Double.self, forKey: .usedPercent)
        self.resetsAt = try? c.decodeIfPresent(String.self, forKey: .resetsAt)
        self.resetsAtMs = try? c.decodeIfPresent(Int64.self, forKey: .resetsAtMs)
        self.exhausted = (try? c.decodeIfPresent(Bool.self, forKey: .exhausted)) ?? false
    }

    public var effectiveUsedPercent: Double? {
        if let u = usedPercent, u.isFinite {
            return min(100, max(0, u))
        }
        if let r = remainingPercent, r.isFinite {
            return min(100, max(0, 100 - r))
        }
        return exhausted ? 100 : nil
    }
}

public struct ProviderQuotaExtraUsage: Codable, Sendable, Equatable {
    public let available: Bool
    public let balance: Double?
    public let limit: Double?
    public let used: Double?
    public let currency: String?
    public let unlimited: Bool?

    public init(
        available: Bool = false,
        balance: Double? = nil,
        limit: Double? = nil,
        used: Double? = nil,
        currency: String? = nil,
        unlimited: Bool? = nil
    ) {
        self.available = available
        self.balance = balance
        self.limit = limit
        self.used = used
        self.currency = currency
        self.unlimited = unlimited
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.available = (try? c.decodeIfPresent(Bool.self, forKey: .available)) ?? false
        self.balance = try? c.decodeIfPresent(Double.self, forKey: .balance)
        self.limit = try? c.decodeIfPresent(Double.self, forKey: .limit)
        self.used = try? c.decodeIfPresent(Double.self, forKey: .used)
        self.currency = try? c.decodeIfPresent(String.self, forKey: .currency)
        self.unlimited = try? c.decodeIfPresent(Bool.self, forKey: .unlimited)
    }
}

public struct ProviderQuotaReading: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(nodeId):\(provider)" }
    public let nodeId: String
    public let nodeName: String?
    public let scope: String?
    public let provider: String
    public let displayName: String
    public let status: ProviderQuotaStatus
    public let source: ProviderQuotaSource
    public let planType: String?
    public let reason: String?
    public let windows: [ProviderQuotaWindow]
    public let buckets: [ProviderQuotaBucket]
    public let extraUsage: ProviderQuotaExtraUsage?
    public let fetchedAt: Int64
    public let stale: Bool
    public let staleReason: String?
    public let lastError: String?
    public let cooldownUntilMs: Int64?

    public init(
        nodeId: String,
        nodeName: String? = nil,
        scope: String? = nil,
        provider: String,
        displayName: String,
        status: ProviderQuotaStatus,
        source: ProviderQuotaSource,
        planType: String? = nil,
        reason: String? = nil,
        windows: [ProviderQuotaWindow] = [],
        buckets: [ProviderQuotaBucket] = [],
        extraUsage: ProviderQuotaExtraUsage? = nil,
        fetchedAt: Int64 = 0,
        stale: Bool = false,
        staleReason: String? = nil,
        lastError: String? = nil,
        cooldownUntilMs: Int64? = nil
    ) {
        self.nodeId = nodeId
        self.nodeName = nodeName
        self.scope = scope
        self.provider = provider
        self.displayName = displayName
        self.status = status
        self.source = source
        self.planType = planType
        self.reason = reason
        self.windows = windows
        self.buckets = buckets
        self.extraUsage = extraUsage
        self.fetchedAt = fetchedAt
        self.stale = stale
        self.staleReason = staleReason
        self.lastError = lastError
        self.cooldownUntilMs = cooldownUntilMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.nodeId = (try? c.decodeIfPresent(String.self, forKey: .nodeId)) ?? "hub"
        self.nodeName = try? c.decodeIfPresent(String.self, forKey: .nodeName)
        self.scope = try? c.decodeIfPresent(String.self, forKey: .scope)
        let prov = (try? c.decodeIfPresent(String.self, forKey: .provider)) ?? "unknown"
        self.provider = prov
        self.displayName = (try? c.decodeIfPresent(String.self, forKey: .displayName)) ?? prov
        self.status = (try? c.decodeIfPresent(ProviderQuotaStatus.self, forKey: .status)) ?? .unknown
        self.source = (try? c.decodeIfPresent(ProviderQuotaSource.self, forKey: .source)) ?? .unknown
        self.planType = try? c.decodeIfPresent(String.self, forKey: .planType)
        self.reason = try? c.decodeIfPresent(String.self, forKey: .reason)
        self.windows = (try? c.decodeIfPresent([ProviderQuotaWindow].self, forKey: .windows)) ?? []
        self.buckets = (try? c.decodeIfPresent([ProviderQuotaBucket].self, forKey: .buckets)) ?? []
        self.extraUsage = try? c.decodeIfPresent(ProviderQuotaExtraUsage.self, forKey: .extraUsage)
        self.fetchedAt = (try? c.decodeIfPresent(Int64.self, forKey: .fetchedAt)) ?? 0
        self.stale = (try? c.decodeIfPresent(Bool.self, forKey: .stale)) ?? false
        self.staleReason = try? c.decodeIfPresent(String.self, forKey: .staleReason)
        self.lastError = try? c.decodeIfPresent(String.self, forKey: .lastError)
        self.cooldownUntilMs = try? c.decodeIfPresent(Int64.self, forKey: .cooldownUntilMs)
    }

    /// Synthesizes primary display windows from `windows`, falling back to `buckets` when a provider only reports model buckets.
    public var displayWindows: [ProviderQuotaWindow] {
        if !windows.isEmpty {
            return windows
        }
        return buckets.map { b in
            ProviderQuotaWindow(
                id: b.id,
                label: b.window.map { "\(b.name) · \($0)" } ?? b.name,
                usedPercent: b.usedPercent,
                remainingPercent: b.remainingPercent,
                resetsAt: b.resetsAt,
                resetsAtMs: b.resetsAtMs,
                exhausted: b.exhausted
            )
        }
    }
}

public struct ProviderQuotaPolicy: Codable, Sendable, Equatable {
    public let claudeOAuthManualCheckEnabled: Bool
    public let backgroundRefreshMinIntervalMs: Int?
    public let freshnessTtlMs: Int?

    public init(
        claudeOAuthManualCheckEnabled: Bool = false,
        backgroundRefreshMinIntervalMs: Int? = nil,
        freshnessTtlMs: Int? = nil
    ) {
        self.claudeOAuthManualCheckEnabled = claudeOAuthManualCheckEnabled
        self.backgroundRefreshMinIntervalMs = backgroundRefreshMinIntervalMs
        self.freshnessTtlMs = freshnessTtlMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.claudeOAuthManualCheckEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .claudeOAuthManualCheckEnabled)) ?? false
        self.backgroundRefreshMinIntervalMs = try? c.decodeIfPresent(Int.self, forKey: .backgroundRefreshMinIntervalMs)
        self.freshnessTtlMs = try? c.decodeIfPresent(Int.self, forKey: .freshnessTtlMs)
    }
}

public struct ProviderQuotaNodeStatus: Codable, Sendable, Equatable, Identifiable {
    public var id: String { nodeId }
    public let nodeId: String
    public let nodeName: String?
    public let status: String
    public let error: String?

    public init(nodeId: String, nodeName: String? = nil, status: String = "ok", error: String? = nil) {
        self.nodeId = nodeId
        self.nodeName = nodeName
        self.status = status
        self.error = error
    }
}

public struct ProviderQuotaResponse: Codable, Sendable, Equatable {
    public let generatedAt: Int64
    public let policy: ProviderQuotaPolicy?
    public let readings: [ProviderQuotaReading]
    public let nodeStatuses: [ProviderQuotaNodeStatus]

    public init(
        generatedAt: Int64 = 0,
        policy: ProviderQuotaPolicy? = nil,
        readings: [ProviderQuotaReading] = [],
        nodeStatuses: [ProviderQuotaNodeStatus] = []
    ) {
        self.generatedAt = generatedAt
        self.policy = policy
        self.readings = readings
        self.nodeStatuses = nodeStatuses
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.generatedAt = (try? c.decodeIfPresent(Int64.self, forKey: .generatedAt)) ?? 0
        self.policy = try? c.decodeIfPresent(ProviderQuotaPolicy.self, forKey: .policy)
        self.readings = (try? c.decodeIfPresent([ProviderQuotaReading].self, forKey: .readings)) ?? []
        self.nodeStatuses = (try? c.decodeIfPresent([ProviderQuotaNodeStatus].self, forKey: .nodeStatuses)) ?? []
    }
}

// MARK: - Cost Budgets

public enum CostBudgetScopeType: String, Codable, Sendable, Equatable {
    case global
    case bot
    case workstream
    case unknown

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? ""
        self = CostBudgetScopeType(rawValue: raw) ?? .unknown
    }
}

public enum CostBudgetWindow: String, Codable, Sendable, Equatable {
    case daily
    case monthly
    case unknown

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? ""
        self = CostBudgetWindow(rawValue: raw) ?? .unknown
    }
}

public enum CostBudgetAction: String, Codable, Sendable, Equatable {
    case warn
    case escalateL2 = "escalate_l2"
    case block
    case unknown

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? ""
        self = CostBudgetAction(rawValue: raw) ?? .unknown
    }
}

public struct CostBudgetStatusItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let scopeType: CostBudgetScopeType
    public let scopeId: String?
    public let scopeLabel: String?
    public let window: CostBudgetWindow
    public let softWarnUsd: Double?
    public let hardLimitUsd: Double?
    public let action: CostBudgetAction
    public let enabled: Bool
    public let currentSpendUsd: Double
    public let windowStartAt: Int64?
    public let windowEndAt: Int64?
    public let softWarnReached: Bool
    public let hardLimitReached: Bool
    public let utilizationPct: Double?

    public init(
        id: String,
        scopeType: CostBudgetScopeType,
        scopeId: String? = nil,
        scopeLabel: String? = nil,
        window: CostBudgetWindow,
        softWarnUsd: Double? = nil,
        hardLimitUsd: Double? = nil,
        action: CostBudgetAction = .warn,
        enabled: Bool = true,
        currentSpendUsd: Double = 0,
        windowStartAt: Int64? = nil,
        windowEndAt: Int64? = nil,
        softWarnReached: Bool = false,
        hardLimitReached: Bool = false,
        utilizationPct: Double? = nil
    ) {
        self.id = id
        self.scopeType = scopeType
        self.scopeId = scopeId
        self.scopeLabel = scopeLabel
        self.window = window
        self.softWarnUsd = softWarnUsd
        self.hardLimitUsd = hardLimitUsd
        self.action = action
        self.enabled = enabled
        self.currentSpendUsd = currentSpendUsd
        self.windowStartAt = windowStartAt
        self.windowEndAt = windowEndAt
        self.softWarnReached = softWarnReached
        self.hardLimitReached = hardLimitReached
        self.utilizationPct = utilizationPct
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        self.scopeType = (try? c.decodeIfPresent(CostBudgetScopeType.self, forKey: .scopeType)) ?? .unknown
        self.scopeId = try? c.decodeIfPresent(String.self, forKey: .scopeId)
        self.scopeLabel = try? c.decodeIfPresent(String.self, forKey: .scopeLabel)
        self.window = (try? c.decodeIfPresent(CostBudgetWindow.self, forKey: .window)) ?? .unknown
        self.softWarnUsd = try? c.decodeIfPresent(Double.self, forKey: .softWarnUsd)
        self.hardLimitUsd = try? c.decodeIfPresent(Double.self, forKey: .hardLimitUsd)
        self.action = (try? c.decodeIfPresent(CostBudgetAction.self, forKey: .action)) ?? .warn
        self.enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        self.currentSpendUsd = (try? c.decodeIfPresent(Double.self, forKey: .currentSpendUsd)) ?? 0
        self.windowStartAt = try? c.decodeIfPresent(Int64.self, forKey: .windowStartAt)
        self.windowEndAt = try? c.decodeIfPresent(Int64.self, forKey: .windowEndAt)
        self.softWarnReached = (try? c.decodeIfPresent(Bool.self, forKey: .softWarnReached)) ?? false
        self.hardLimitReached = (try? c.decodeIfPresent(Bool.self, forKey: .hardLimitReached)) ?? false
        self.utilizationPct = try? c.decodeIfPresent(Double.self, forKey: .utilizationPct)
    }

    public var effectiveLimitUsd: Double? {
        hardLimitUsd ?? softWarnUsd
    }

    public var effectiveUtilizationPercent: Double {
        if let pct = utilizationPct, pct.isFinite {
            return max(0, pct)
        }
        if let lim = effectiveLimitUsd, lim > 0 {
            return max(0, (currentSpendUsd / lim) * 100)
        }
        return 0
    }
}

public struct CostBudgetStatusResponse: Codable, Sendable, Equatable {
    public let generatedAt: Int64
    public let totalDailySpendUsd: Double
    public let totalMonthlySpendUsd: Double
    public let budgets: [CostBudgetStatusItem]

    public init(
        generatedAt: Int64 = 0,
        totalDailySpendUsd: Double = 0,
        totalMonthlySpendUsd: Double = 0,
        budgets: [CostBudgetStatusItem] = []
    ) {
        self.generatedAt = generatedAt
        self.totalDailySpendUsd = totalDailySpendUsd
        self.totalMonthlySpendUsd = totalMonthlySpendUsd
        self.budgets = budgets
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.generatedAt = (try? c.decodeIfPresent(Int64.self, forKey: .generatedAt)) ?? 0
        self.totalDailySpendUsd = (try? c.decodeIfPresent(Double.self, forKey: .totalDailySpendUsd)) ?? 0
        self.totalMonthlySpendUsd = (try? c.decodeIfPresent(Double.self, forKey: .totalMonthlySpendUsd)) ?? 0
        self.budgets = (try? c.decodeIfPresent([CostBudgetStatusItem].self, forKey: .budgets)) ?? []
    }
}

// MARK: - Fleet CLI Versions

public enum CliUpdateStatus: String, Codable, Sendable, Equatable {
    case upToDate = "up_to_date"
    case outdated
    case unknown
    case notInstalled = "not_installed"
    case error

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? ""
        self = CliUpdateStatus(rawValue: raw) ?? .unknown
    }
}

public struct CliUpdatePlan: Codable, Sendable, Equatable {
    public let runnable: Bool
    public let command: String
    public let execCommand: String?
    public let execArgs: [String]?
    public let note: String?

    public init(
        runnable: Bool,
        command: String,
        execCommand: String? = nil,
        execArgs: [String]? = nil,
        note: String? = nil
    ) {
        self.runnable = runnable
        self.command = command
        self.execCommand = execCommand
        self.execArgs = execArgs
        self.note = note
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.runnable = (try? c.decodeIfPresent(Bool.self, forKey: .runnable)) ?? false
        self.command = (try? c.decodeIfPresent(String.self, forKey: .command)) ?? ""
        self.execCommand = try? c.decodeIfPresent(String.self, forKey: .execCommand)
        self.execArgs = try? c.decodeIfPresent([String].self, forKey: .execArgs)
        self.note = try? c.decodeIfPresent(String.self, forKey: .note)
    }
}

public struct CliVersionEntry: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let displayName: String
    public let category: String?
    public let providerId: String?
    public let installed: Bool
    public let installedVersion: String?
    public let latestVersion: String?
    public let status: CliUpdateStatus
    public let installSource: String?
    public let checkedAt: Int64?
    public let writable: Bool?
    public let updatePlan: CliUpdatePlan?

    public init(
        id: String,
        displayName: String,
        category: String? = nil,
        providerId: String? = nil,
        installed: Bool = true,
        installedVersion: String? = nil,
        latestVersion: String? = nil,
        status: CliUpdateStatus = .unknown,
        installSource: String? = nil,
        checkedAt: Int64? = nil,
        writable: Bool? = nil,
        updatePlan: CliUpdatePlan? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.category = category
        self.providerId = providerId
        self.installed = installed
        self.installedVersion = installedVersion
        self.latestVersion = latestVersion
        self.status = status
        self.installSource = installSource
        self.checkedAt = checkedAt
        self.writable = writable
        self.updatePlan = updatePlan
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let entryId = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        self.id = entryId
        self.displayName = (try? c.decodeIfPresent(String.self, forKey: .displayName)) ?? entryId
        self.category = try? c.decodeIfPresent(String.self, forKey: .category)
        self.providerId = try? c.decodeIfPresent(String.self, forKey: .providerId)
        self.installed = (try? c.decodeIfPresent(Bool.self, forKey: .installed)) ?? false
        self.installedVersion = try? c.decodeIfPresent(String.self, forKey: .installedVersion)
        self.latestVersion = try? c.decodeIfPresent(String.self, forKey: .latestVersion)
        self.status = (try? c.decodeIfPresent(CliUpdateStatus.self, forKey: .status)) ?? .unknown
        self.installSource = try? c.decodeIfPresent(String.self, forKey: .installSource)
        self.checkedAt = try? c.decodeIfPresent(Int64.self, forKey: .checkedAt)
        self.writable = try? c.decodeIfPresent(Bool.self, forKey: .writable)
        self.updatePlan = try? c.decodeIfPresent(CliUpdatePlan.self, forKey: .updatePlan)
    }

    /// Whether remote update can be triggered from the control plane.
    /// Older Hubs omitting `updatePlan` default to `true`; newer Hubs authoritatively set `updatePlan.runnable`.
    public var isUpdatableRemotely: Bool {
        updatePlan?.runnable ?? true
    }
}

public struct CliUpdateRequest: Codable, Sendable, Equatable {
    public let cli: String
    public let forceIfBusy: Bool

    public init(cli: String, forceIfBusy: Bool = false) {
        self.cli = cli
        self.forceIfBusy = forceIfBusy
    }
}

public struct CliUpdateResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let nodeId: String?
    public let cli: String
    public let previousVersion: String?
    public let newVersion: String?
    public let verified: Bool
    public let command: String?
    public let stdout: String
    public let stderr: String
    public let exitCode: Int?
    public let error: String?
    public let updatedAt: Int64

    public init(
        ok: Bool,
        nodeId: String? = nil,
        cli: String,
        previousVersion: String? = nil,
        newVersion: String? = nil,
        verified: Bool = false,
        command: String? = nil,
        stdout: String = "",
        stderr: String = "",
        exitCode: Int? = nil,
        error: String? = nil,
        updatedAt: Int64 = 0
    ) {
        self.ok = ok
        self.nodeId = nodeId
        self.cli = cli
        self.previousVersion = previousVersion
        self.newVersion = newVersion
        self.verified = verified
        self.command = command
        self.stdout = stdout
        self.stderr = stderr
        self.exitCode = exitCode
        self.error = error
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        self.nodeId = try? c.decodeIfPresent(String.self, forKey: .nodeId)
        self.cli = (try? c.decodeIfPresent(String.self, forKey: .cli)) ?? ""
        self.previousVersion = try? c.decodeIfPresent(String.self, forKey: .previousVersion)
        self.newVersion = try? c.decodeIfPresent(String.self, forKey: .newVersion)
        self.verified = (try? c.decodeIfPresent(Bool.self, forKey: .verified)) ?? false
        self.command = try? c.decodeIfPresent(String.self, forKey: .command)
        self.stdout = (try? c.decodeIfPresent(String.self, forKey: .stdout)) ?? ""
        self.stderr = (try? c.decodeIfPresent(String.self, forKey: .stderr)) ?? ""
        self.exitCode = try? c.decodeIfPresent(Int.self, forKey: .exitCode)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
        self.updatedAt = (try? c.decodeIfPresent(Int64.self, forKey: .updatedAt)) ?? 0
    }
}

public enum CliUpdateError: Error, Sendable, Equatable, LocalizedError {
    case providerBusy(String)
    case inProgress(String)
    case forbiddenScope(String)
    case nodeOffline(String)
    case biometricCancelled(String)
    case failed(String)

    public var errorDescription: String? {
        switch self {
        case .providerBusy(let msg),
             .inProgress(let msg),
             .forbiddenScope(let msg),
             .nodeOffline(let msg),
             .biometricCancelled(let msg),
             .failed(let msg):
            return msg
        }
    }
}

public enum CliUpdateItemStatus: Sendable, Equatable, Identifiable {
    case updated(CliUpdateResult)
    case busy(cli: String, message: String)
    case inProgress(cli: String, message: String)
    case forbiddenScope(cli: String, message: String)
    case nodeOffline(cli: String, message: String)
    case failed(cli: String, message: String, result: CliUpdateResult? = nil)

    public var id: String { cli }

    public var cli: String {
        switch self {
        case .updated(let result): return result.cli
        case .busy(let cli, _),
             .inProgress(let cli, _),
             .forbiddenScope(let cli, _),
             .nodeOffline(let cli, _),
             .failed(let cli, _, _):
            return cli
        }
    }

    public var isSuccess: Bool {
        if case .updated = self { return true }
        return false
    }

    public var errorMessage: String? {
        switch self {
        case .updated: return nil
        case .busy(_, let msg),
             .inProgress(_, let msg),
             .forbiddenScope(_, let msg),
             .nodeOffline(_, let msg),
             .failed(_, let msg, _):
            return msg
        }
    }
}

public struct CliUpdateResponse: Sendable, Equatable {
    public let nodeId: String
    public let items: [CliUpdateItemStatus]

    public init(nodeId: String, items: [CliUpdateItemStatus]) {
        self.nodeId = nodeId
        self.items = items
    }

    public var succeededCount: Int {
        items.filter(\.isSuccess).count
    }

    public var failedCount: Int {
        items.count - succeededCount
    }

    public var allSucceeded: Bool {
        !items.isEmpty && failedCount == 0
    }

    public var hasForbiddenScope: Bool {
        items.contains {
            if case .forbiddenScope = $0 { return true }
            return false
        }
    }

    public var hasNodeOffline: Bool {
        items.contains {
            if case .nodeOffline = $0 { return true }
            return false
        }
    }

    public var busyProviders: [String] {
        items.compactMap {
            if case .busy(let cli, _) = $0 { return cli }
            return nil
        }
    }

    public var inProgressProviders: [String] {
        items.compactMap {
            if case .inProgress(let cli, _) = $0 { return cli }
            return nil
        }
    }

    public var firstErrorMessage: String? {
        items.compactMap(\.errorMessage).first
    }
}

public struct DeviceMeResponse: Codable, Sendable, Equatable {
    public let kind: String?
    public let device: ClientDeviceRecord?
    public let scopes: [String]

    private struct PartialDeviceScopes: Decodable {
        let scopes: [String]?
    }

    enum CodingKeys: String, CodingKey {
        case kind
        case device
        case scopes
    }

    public init(
        kind: String? = "device",
        device: ClientDeviceRecord? = nil,
        scopes: [String] = []
    ) {
        self.kind = kind
        self.device = device
        self.scopes = scopes
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = try? c.decodeIfPresent(String.self, forKey: .kind)
        let decodedDevice = try? c.decodeIfPresent(ClientDeviceRecord.self, forKey: .device)
        self.device = decodedDevice
        let topScopes = try? c.decodeIfPresent([String].self, forKey: .scopes)
        if let topScopes {
            self.scopes = topScopes
        } else if let deviceScopes = decodedDevice?.scopes {
            self.scopes = deviceScopes
        } else if let partial = try? c.decodeIfPresent(PartialDeviceScopes.self, forKey: .device),
                  let partialScopes = partial.scopes {
            self.scopes = partialScopes
        } else {
            self.scopes = []
        }
    }

    public var effectiveScopes: [String] {
        if !scopes.isEmpty { return scopes }
        return device?.scopes ?? []
    }

    public var hasAdminScope: Bool {
        Self.hasAdminScope(effectiveScopes)
    }

    public static func hasAdminScope(_ scopes: [String]) -> Bool {
        scopes.contains { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "admin" }
    }
}

public extension ClientDeviceRecord {
    var hasAdminScope: Bool {
        DeviceMeResponse.hasAdminScope(scopes)
    }
}

public struct NodeCliVersionsReport: Codable, Sendable, Equatable, Identifiable {
    public var id: String { nodeId ?? nodeName ?? "node" }
    public let nodeId: String?
    public let nodeName: String?
    public let platform: String?
    public let arch: String?
    public let status: String
    public let checkedAt: Int64?
    public let cached: Bool
    public let entries: [CliVersionEntry]
    public let outdatedCount: Int
    public let error: String?

    public init(
        nodeId: String? = nil,
        nodeName: String? = nil,
        platform: String? = nil,
        arch: String? = nil,
        status: String = "ok",
        checkedAt: Int64? = nil,
        cached: Bool = false,
        entries: [CliVersionEntry] = [],
        outdatedCount: Int? = nil,
        error: String? = nil
    ) {
        self.nodeId = nodeId
        self.nodeName = nodeName
        self.platform = platform
        self.arch = arch
        self.status = status
        self.checkedAt = checkedAt
        self.cached = cached
        self.entries = entries
        self.outdatedCount = outdatedCount ?? entries.filter { $0.status == .outdated }.count
        self.error = error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.nodeId = try? c.decodeIfPresent(String.self, forKey: .nodeId)
        self.nodeName = try? c.decodeIfPresent(String.self, forKey: .nodeName)
        self.platform = try? c.decodeIfPresent(String.self, forKey: .platform)
        self.arch = try? c.decodeIfPresent(String.self, forKey: .arch)
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "ok"
        self.checkedAt = try? c.decodeIfPresent(Int64.self, forKey: .checkedAt)
        self.cached = (try? c.decodeIfPresent(Bool.self, forKey: .cached)) ?? false
        let decodedEntries = (try? c.decodeIfPresent([CliVersionEntry].self, forKey: .entries)) ?? []
        self.entries = decodedEntries
        self.outdatedCount = (try? c.decodeIfPresent(Int.self, forKey: .outdatedCount))
            ?? decodedEntries.filter { $0.status == .outdated }.count
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }

    public var outdatedEntries: [CliVersionEntry] {
        entries.filter { $0.status == .outdated }
    }

    public var runnableOutdatedEntries: [CliVersionEntry] {
        outdatedEntries.filter(\.isUpdatableRemotely)
    }
}

public struct FleetCliVersionsResponse: Codable, Sendable, Equatable {
    public let generatedAt: Int64
    public let totalOutdated: Int
    public let nodes: [NodeCliVersionsReport]

    public init(generatedAt: Int64 = 0, totalOutdated: Int = 0, nodes: [NodeCliVersionsReport] = []) {
        self.generatedAt = generatedAt
        self.totalOutdated = totalOutdated
        self.nodes = nodes
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.generatedAt = (try? c.decodeIfPresent(Int64.self, forKey: .generatedAt)) ?? 0
        let decodedNodes = (try? c.decodeIfPresent([NodeCliVersionsReport].self, forKey: .nodes)) ?? []
        self.nodes = decodedNodes
        self.totalOutdated = (try? c.decodeIfPresent(Int.self, forKey: .totalOutdated))
            ?? decodedNodes.reduce(0) { $0 + $1.outdatedCount }
    }
}

public struct FleetQuotaGlanceSnapshot: Sendable, Equatable {
    public let quota: ProviderQuotaResponse?
    public let budgets: CostBudgetStatusResponse?
    public let cliVersions: FleetCliVersionsResponse?

    public init(
        quota: ProviderQuotaResponse? = nil,
        budgets: CostBudgetStatusResponse? = nil,
        cliVersions: FleetCliVersionsResponse? = nil
    ) {
        self.quota = quota
        self.budgets = budgets
        self.cliVersions = cliVersions
    }

    public var hasAnyData: Bool {
        let hasQuota = !(quota?.readings.isEmpty ?? true)
        let hasBudgets = !(budgets?.budgets.isEmpty ?? true)
            || (budgets?.totalDailySpendUsd ?? 0) > 0
            || (budgets?.totalMonthlySpendUsd ?? 0) > 0
        let hasOutdatedCli = (cliVersions?.totalOutdated ?? 0) > 0
        return hasQuota || hasBudgets || hasOutdatedCli
    }
}

// MARK: - 3. Contextual Side Chat Models

public struct SidechatSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let parentSessionId: String
    public let botId: String
    public let nodeId: String
    public let title: String?
    public let provider: String
    public let model: String
    public let effort: String?
    public let canRun: Bool
    public let permissionMode: String?
    public let effectivePermissionMode: String
    public let sharesParentWorkspace: Bool
    public let closed: Bool
    public let status: String
    public let turnCount: Int
    public let firstUserPreview: String?
    public let lastMessagePreview: String?
    public let createdAt: Int64
    public let updatedAt: Int64

    public init(
        id: String,
        parentSessionId: String,
        botId: String,
        nodeId: String,
        title: String? = nil,
        provider: String = "claude",
        model: String = "default",
        effort: String? = nil,
        canRun: Bool = true,
        permissionMode: String? = nil,
        effectivePermissionMode: String? = nil,
        sharesParentWorkspace: Bool = true,
        closed: Bool = false,
        status: String = "idle",
        turnCount: Int = 0,
        firstUserPreview: String? = nil,
        lastMessagePreview: String? = nil,
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.parentSessionId = parentSessionId
        self.botId = botId
        self.nodeId = nodeId
        self.title = title
        self.provider = provider
        self.model = model
        self.effort = effort
        self.canRun = canRun
        self.permissionMode = permissionMode
        self.effectivePermissionMode = effectivePermissionMode ?? (canRun ? "full_access" : "read_only")
        self.sharesParentWorkspace = sharesParentWorkspace
        self.closed = closed
        self.status = status
        self.turnCount = turnCount
        self.firstUserPreview = firstUserPreview
        self.lastMessagePreview = lastMessagePreview
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        self.parentSessionId = (try? c.decodeIfPresent(String.self, forKey: .parentSessionId)) ?? ""
        self.botId = (try? c.decodeIfPresent(String.self, forKey: .botId)) ?? ""
        self.nodeId = (try? c.decodeIfPresent(String.self, forKey: .nodeId)) ?? ""
        self.title = try? c.decodeIfPresent(String.self, forKey: .title)
        self.provider = (try? c.decodeIfPresent(String.self, forKey: .provider)) ?? "unknown"
        self.model = (try? c.decodeIfPresent(String.self, forKey: .model)) ?? "default"
        self.effort = try? c.decodeIfPresent(String.self, forKey: .effort)
        let decodedCanRun = (try? c.decodeIfPresent(Bool.self, forKey: .canRun)) ?? true
        let decodedEffective = (try? c.decodeIfPresent(String.self, forKey: .effectivePermissionMode))
            ?? (decodedCanRun ? "full_access" : "read_only")
        self.canRun = decodedCanRun
        self.permissionMode = try? c.decodeIfPresent(String.self, forKey: .permissionMode)
        self.effectivePermissionMode = decodedEffective
        self.sharesParentWorkspace = (try? c.decodeIfPresent(Bool.self, forKey: .sharesParentWorkspace)) ?? true
        self.closed = (try? c.decodeIfPresent(Bool.self, forKey: .closed)) ?? false
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "idle"
        self.turnCount = (try? c.decodeIfPresent(Int.self, forKey: .turnCount)) ?? 0
        self.firstUserPreview = try? c.decodeIfPresent(String.self, forKey: .firstUserPreview)
        self.lastMessagePreview = try? c.decodeIfPresent(String.self, forKey: .lastMessagePreview)
        self.createdAt = (try? c.decodeIfPresent(Int64.self, forKey: .createdAt)) ?? 0
        self.updatedAt = (try? c.decodeIfPresent(Int64.self, forKey: .updatedAt)) ?? 0
    }

    public var displayTitle: String {
        if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            return t
        }
        if let preview = firstUserPreview?.trimmingCharacters(in: .whitespacesAndNewlines), !preview.isEmpty {
            return String(preview.prefix(48))
        }
        return "Side Chat"
    }

    public var resolvedEffectivePermissionMode: SessionPermissionMode {
        SessionPermissionMode.from(effectivePermissionMode, fallback: canRun ? .fullAccess : .readOnly)
    }

    public var isActiveTurn: Bool {
        status == "running" || status == "awaiting_approval" || status == "checkpointing"
    }
}

public struct SidechatCreateInput: Encodable, Sendable, Equatable {
    public let title: String?
    public let firstQuestion: String?
    public let provider: String?
    public let model: String?
    public let effort: String?
    public let canRun: Bool?
    public let permissionMode: String?

    public init(
        title: String? = nil,
        firstQuestion: String? = nil,
        provider: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        canRun: Bool? = nil,
        permissionMode: String? = nil
    ) {
        self.title = title
        self.firstQuestion = firstQuestion
        self.provider = provider
        self.model = model
        self.effort = effort
        self.canRun = canRun
        self.permissionMode = permissionMode
    }
}

public struct SidechatUpdateInput: Encodable, Sendable, Equatable {
    public let title: String?
    public let canRun: Bool?
    public let permissionMode: String?
    public let includePermissionModeNull: Bool
    public let closed: Bool?

    enum CodingKeys: String, CodingKey {
        case title
        case canRun
        case permissionMode
        case closed
    }

    public init(
        title: String? = nil,
        canRun: Bool? = nil,
        permissionMode: String? = nil,
        includePermissionModeNull: Bool = false,
        closed: Bool? = nil
    ) {
        self.title = title
        self.canRun = canRun
        self.permissionMode = permissionMode
        self.includePermissionModeNull = includePermissionModeNull
        self.closed = closed
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let title { try c.encode(title, forKey: .title) }
        if let canRun { try c.encode(canRun, forKey: .canRun) }
        if let permissionMode {
            try c.encode(permissionMode, forKey: .permissionMode)
        } else if includePermissionModeNull {
            try c.encodeNil(forKey: .permissionMode)
        }
        if let closed { try c.encode(closed, forKey: .closed) }
    }
}

public struct SidechatListResponse: Codable, Sendable, Equatable {
    public let sidechats: [SidechatSummary]

    public init(sidechats: [SidechatSummary] = []) {
        self.sidechats = sidechats
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.sidechats = (try? c.decodeIfPresent([SidechatSummary].self, forKey: .sidechats)) ?? []
    }
}

public struct SidechatDetailResponse: Codable, Sendable, Equatable {
    public let sidechat: SidechatSummary
    public let session: SessionSummary?

    public init(sidechat: SidechatSummary, session: SessionSummary? = nil) {
        self.sidechat = sidechat
        self.session = session
    }
}

// MARK: - 4. Unified Global Search Models

public enum GlobalSearchHitKind: String, Codable, Sendable, Equatable, CaseIterable {
    case session
    case message
    case workstream
    case doc
    case unknown

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = ((try? container.decode(String.self)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self = GlobalSearchHitKind(rawValue: raw) ?? .unknown
    }
}

public struct GlobalSearchHit: Codable, Sendable, Equatable, Identifiable {
    /// Distinct, stable SwiftUI identifier guaranteed unique across entity kinds & turns.
    public var id: String {
        "\(type.rawValue):\(rawId):\(sessionId ?? ""):\(turnIndex ?? 0):\(slug ?? "")"
    }

    public let type: GlobalSearchHitKind
    public let rawId: String
    public let title: String
    public let snippet: String
    public let score: Double
    public let updatedAt: Int64
    public let sessionId: String?
    public let workstreamId: String?
    public let slug: String?
    public let botId: String?
    public let turnIndex: Int?
    public let role: String?

    enum CodingKeys: String, CodingKey {
        case type
        case rawId = "id"
        case title
        case snippet
        case score
        case updatedAt
        case sessionId
        case workstreamId
        case slug
        case botId
        case turnIndex
        case role
    }

    public init(
        type: GlobalSearchHitKind,
        rawId: String,
        title: String,
        snippet: String,
        score: Double = 0,
        updatedAt: Int64 = 0,
        sessionId: String? = nil,
        workstreamId: String? = nil,
        slug: String? = nil,
        botId: String? = nil,
        turnIndex: Int? = nil,
        role: String? = nil
    ) {
        self.type = type
        self.rawId = rawId
        self.title = title
        self.snippet = snippet
        self.score = score
        self.updatedAt = updatedAt
        self.sessionId = sessionId
        self.workstreamId = workstreamId
        self.slug = slug
        self.botId = botId
        self.turnIndex = turnIndex
        self.role = role
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.type = (try? c.decodeIfPresent(GlobalSearchHitKind.self, forKey: .type)) ?? .unknown
        self.rawId = (try? c.decodeIfPresent(String.self, forKey: .rawId)) ?? UUID().uuidString
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.snippet = (try? c.decodeIfPresent(String.self, forKey: .snippet)) ?? ""
        self.score = (try? c.decodeIfPresent(Double.self, forKey: .score)) ?? 0
        self.updatedAt = (try? c.decodeIfPresent(Int64.self, forKey: .updatedAt)) ?? 0
        self.sessionId = try? c.decodeIfPresent(String.self, forKey: .sessionId)
        self.workstreamId = try? c.decodeIfPresent(String.self, forKey: .workstreamId)
        self.slug = try? c.decodeIfPresent(String.self, forKey: .slug)
        self.botId = try? c.decodeIfPresent(String.self, forKey: .botId)
        self.turnIndex = try? c.decodeIfPresent(Int.self, forKey: .turnIndex)
        self.role = try? c.decodeIfPresent(String.self, forKey: .role)
    }

    public var resolvedSessionId: String? {
        if let sid = sessionId, !sid.isEmpty { return sid }
        if type == .session && !rawId.isEmpty { return rawId }
        return nil
    }

    public var resolvedWorkstreamId: String? {
        if let wsid = workstreamId, !wsid.isEmpty { return wsid }
        if type == .workstream && !rawId.isEmpty { return rawId }
        return nil
    }

    public static func fromLegacySessionHit(_ hit: SessionSearchHit, index: Int = 0) -> GlobalSearchHit {
        GlobalSearchHit(
            type: .message,
            rawId: "\(hit.sessionId)-\(hit.turnIndex)-\(hit.role)-\(index)",
            title: hit.sessionTitle ?? "Session \(hit.sessionId.prefix(8))",
            snippet: hit.snippet.isEmpty ? hit.content : hit.snippet,
            score: 1.0,
            updatedAt: 0,
            sessionId: hit.sessionId,
            botId: hit.botId,
            turnIndex: hit.turnIndex,
            role: hit.role
        )
    }
}

public struct GlobalSearchResponse: Codable, Sendable, Equatable {
    public let hits: [GlobalSearchHit]

    public init(hits: [GlobalSearchHit] = []) {
        self.hits = hits
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.hits = (try? c.decodeIfPresent([GlobalSearchHit].self, forKey: .hits)) ?? []
    }
}

public struct GroupedGlobalSearchResults: Sendable, Equatable {
    public let sessions: [GlobalSearchHit]
    public let messages: [GlobalSearchHit]
    public let workstreams: [GlobalSearchHit]
    public let docs: [GlobalSearchHit]

    public init(hits: [GlobalSearchHit]) {
        var s: [GlobalSearchHit] = []
        var m: [GlobalSearchHit] = []
        var w: [GlobalSearchHit] = []
        var d: [GlobalSearchHit] = []
        for hit in hits {
            switch hit.type {
            case .session: s.append(hit)
            case .message: m.append(hit)
            case .workstream: w.append(hit)
            case .doc: d.append(hit)
            case .unknown: break
            }
        }
        self.sessions = s
        self.messages = m
        self.workstreams = w
        self.docs = d
    }

    public var totalCount: Int {
        sessions.count + messages.count + workstreams.count + docs.count
    }

    public var isEmpty: Bool {
        totalCount == 0
    }
}

// MARK: - Approval Diff Heuristic

public extension ApprovalRequest {
    /// True when an L2 approval request appears to perform a git or file-mutating action
    /// where inspecting the live worktree diff before authorizing is high-value.
    var isLikelyGitOrFileMutating: Bool {
        let haystack = [toolName, summary, commandPreview ?? "", matchedRule ?? "", matchedSnippet ?? ""]
            .joined(separator: " ")
            .lowercased()
        let keywords = [
            "git commit", "git push", "git merge", "git rebase", "git reset", "git checkout",
            "git tag", "git apply", "gh pr", "write_file", "edit_file", "apply_patch",
            "patch", "worktree", "rm -rf", "rm -r", "mv ", "cp ",
        ]
        return keywords.contains { haystack.contains($0) }
    }
}
