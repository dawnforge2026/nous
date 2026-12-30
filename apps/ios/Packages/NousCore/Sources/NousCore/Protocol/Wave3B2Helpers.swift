import Foundation

// MARK: - 1. Visual Cron Expression Builder & Parser

public enum VisualCronFrequency: String, CaseIterable, Sendable, Equatable, Identifiable {
    case daily
    case weekdays
    case weekly

    public var id: String { rawValue }
}

/// Standard 5-field cron day-of-week values (`0` = Sunday, `1` = Monday ... `6` = Saturday).
public enum CronWeekday: Int, CaseIterable, Sendable, Equatable, Hashable, Identifiable, Comparable {
    case monday = 1
    case tuesday = 2
    case wednesday = 3
    case thursday = 4
    case friday = 5
    case saturday = 6
    case sunday = 0

    public var id: Int { rawValue }

    /// Display order starting Monday (`0`) through Sunday (`6`).
    public var displayOrder: Int {
        self == .sunday ? 6 : rawValue - 1
    }

    public static func < (lhs: CronWeekday, rhs: CronWeekday) -> Bool {
        lhs.displayOrder < rhs.displayOrder
    }

    public var shortEnglish: String {
        switch self {
        case .monday: return "M"
        case .tuesday: return "T"
        case .wednesday: return "W"
        case .thursday: return "T"
        case .friday: return "F"
        case .saturday: return "S"
        case .sunday: return "S"
        }
    }

    public var labelEnglish: String {
        switch self {
        case .monday: return "Mon"
        case .tuesday: return "Tue"
        case .wednesday: return "Wed"
        case .thursday: return "Thu"
        case .friday: return "Fri"
        case .saturday: return "Sat"
        case .sunday: return "Sun"
        }
    }

    public var labelChinese: String {
        switch self {
        case .monday: return "一"
        case .tuesday: return "二"
        case .wednesday: return "三"
        case .thursday: return "四"
        case .friday: return "五"
        case .saturday: return "六"
        case .sunday: return "日"
        }
    }

    public static let weekdaySet: Set<CronWeekday> = [.monday, .tuesday, .wednesday, .thursday, .friday]
    public static let allWeekdaysSet: Set<CronWeekday> = Set(CronWeekday.allCases)
}

/// Visual schedule model that converts bidirectionally with standard 5-field cron expressions
/// (`minute hour * * dow`). Complex expressions (steps, ranges in min/hour, specific DOM/month)
/// return `nil` from `parse(from:)` so the UI can preserve them in Advanced Cron mode.
public struct VisualCronSchedule: Sendable, Equatable {
    public var frequency: VisualCronFrequency
    public var hour: Int
    public var minute: Int
    public var weekdays: Set<CronWeekday>

    public init(
        frequency: VisualCronFrequency = .weekdays,
        hour: Int = 9,
        minute: Int = 30,
        weekdays: Set<CronWeekday> = [.monday, .wednesday, .friday]
    ) {
        self.frequency = frequency
        self.hour = min(23, max(0, hour))
        self.minute = min(59, max(0, minute))
        self.weekdays = weekdays.isEmpty ? [.monday] : weekdays
    }

    public var formattedTime: String {
        String(format: "%02d:%02d", hour, minute)
    }

    public func toCronExpression() -> String {
        let clampedMin = min(59, max(0, minute))
        let clampedHour = min(23, max(0, hour))
        let dowField: String
        switch frequency {
        case .daily:
            dowField = "*"
        case .weekdays:
            dowField = "1-5"
        case .weekly:
            let effective = weekdays.isEmpty ? Set([CronWeekday.monday]) : weekdays
            if effective == CronWeekday.allWeekdaysSet {
                dowField = "*"
            } else if effective == CronWeekday.weekdaySet {
                dowField = "1-5"
            } else {
                // Standard cron numeric ordering: 0 (Sun) or 1..6; sort by display order (Mon..Sat, Sun=0 at end) or numeric
                let sortedNums = effective.map(\.rawValue).sorted()
                dowField = sortedNums.map(String.init).joined(separator: ",")
            }
        }
        return "\(clampedMin) \(clampedHour) * * \(dowField)"
    }

    public static func parse(from expr: String) -> VisualCronSchedule? {
        let fields = expr
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
        guard fields.count == 5 else { return nil }

        guard let minVal = Int(fields[0]), (0...59).contains(minVal),
              let hourVal = Int(fields[1]), (0...23).contains(hourVal),
              fields[2] == "*",
              fields[3] == "*" else {
            return nil
        }

        let dowRaw = fields[4].uppercased()
        if dowRaw == "*" || dowRaw == "0-6" || dowRaw == "1-7" || dowRaw == "0-7" {
            return VisualCronSchedule(
                frequency: .daily,
                hour: hourVal,
                minute: minVal,
                weekdays: CronWeekday.allWeekdaysSet
            )
        }
        if dowRaw == "1-5" || dowRaw == "MON-FRI" {
            return VisualCronSchedule(
                frequency: .weekdays,
                hour: hourVal,
                minute: minVal,
                weekdays: CronWeekday.weekdaySet
            )
        }

        guard let parsedDays = parseDowSet(dowRaw), !parsedDays.isEmpty else {
            return nil
        }
        if parsedDays == CronWeekday.allWeekdaysSet {
            return VisualCronSchedule(
                frequency: .daily,
                hour: hourVal,
                minute: minVal,
                weekdays: parsedDays
            )
        }
        if parsedDays == CronWeekday.weekdaySet {
            return VisualCronSchedule(
                frequency: .weekdays,
                hour: hourVal,
                minute: minVal,
                weekdays: parsedDays
            )
        }
        return VisualCronSchedule(
            frequency: .weekly,
            hour: hourVal,
            minute: minVal,
            weekdays: parsedDays
        )
    }

    public func humanSummary(chinese: Bool) -> String {
        switch frequency {
        case .daily:
            return chinese ? "每天 \(formattedTime)" : "Every day at \(formattedTime)"
        case .weekdays:
            return chinese ? "工作日 \(formattedTime)" : "Weekdays at \(formattedTime)"
        case .weekly:
            let sorted = weekdays.sorted()
            if chinese {
                let days = sorted.map { "周\($0.labelChinese)" }.joined(separator: "、")
                return "每\(days) \(formattedTime)"
            } else {
                let days = sorted.map(\.labelEnglish).joined(separator: ", ")
                return "Weekly (\(days)) at \(formattedTime)"
            }
        }
    }

    private static func parseDowSet(_ raw: String) -> Set<CronWeekday>? {
        var result: Set<CronWeekday> = []
        let tokens = raw.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
        guard !tokens.isEmpty else { return nil }
        for token in tokens {
            let trimmed = token.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty, !trimmed.contains("/") else { return nil }
            if trimmed.contains("-") {
                let bounds = trimmed.split(separator: "-", omittingEmptySubsequences: false).map(String.init)
                guard bounds.count == 2,
                      let startNum = parseSingleDowRawNumber(bounds[0]),
                      let endNum = parseSingleDowRawNumber(bounds[1]),
                      startNum <= endNum else {
                    return nil
                }
                for n in startNum...endNum {
                    let normalized = (n == 7) ? 0 : n
                    guard let day = CronWeekday(rawValue: normalized) else { return nil }
                    result.insert(day)
                }
            } else {
                guard let num = parseSingleDowRawNumber(trimmed) else { return nil }
                let normalized = (num == 7) ? 0 : num
                guard let day = CronWeekday(rawValue: normalized) else { return nil }
                result.insert(day)
            }
        }
        return result
    }

    private static func parseSingleDowRawNumber(_ token: String) -> Int? {
        if let n = Int(token), (0...7).contains(n) {
            return n
        }
        switch token.uppercased() {
        case "SUN": return 0
        case "MON": return 1
        case "TUE": return 2
        case "WED": return 3
        case "THU": return 4
        case "FRI": return 5
        case "SAT": return 6
        default: return nil
        }
    }
}

// MARK: - 2. Compact iPhone Diff Gutter & Hunk Navigation Helpers

public struct CompactDiffGutterEntry: Sendable, Equatable {
    public let lineNumberText: String
    public let railSymbol: String
    public let displayCodeText: String

    public init(lineNumberText: String, railSymbol: String, displayCodeText: String) {
        self.lineNumberText = lineNumberText
        self.railSymbol = railSymbol
        self.displayCodeText = displayCodeText
    }
}

public struct DiffHunkNavTarget: Identifiable, Sendable, Equatable {
    public let id: String
    public let fileId: String
    public let filePath: String
    public let fileIndex: Int
    public let hunkIndex: Int
    public let header: String

    public init(
        id: String,
        fileId: String,
        filePath: String,
        fileIndex: Int,
        hunkIndex: Int,
        header: String
    ) {
        self.id = id
        self.fileId = fileId
        self.filePath = filePath
        self.fileIndex = fileIndex
        self.hunkIndex = hunkIndex
        self.header = header
    }
}

public enum CompactDiffGutterFormatter {
    public static let compactBreakpointWidth: Double = 430.0

    public static func shouldUseCompactGutter(viewportWidth: Double) -> Bool {
        viewportWidth < compactBreakpointWidth
    }

    public static func defaultWrapCodeLines(viewportWidth: Double) -> Bool {
        viewportWidth < compactBreakpointWidth
    }

    /// Formats a unified diff line for compact single-gutter iPhone rendering:
    /// - Single line number: `newLineNumber` for additions/context, `oldLineNumber` for deletions.
    /// - Dedicated subtle rail symbol (`+`, `-`, or space).
    /// - Strips redundant leading diff sigil (`+`, `-`, ` `) from code body so syntax highlighting & width stay clean.
    public static func format(line: SessionDiffLine) -> CompactDiffGutterEntry {
        switch line.kind {
        case .addition:
            let num = line.newLineNumber.map(String.init) ?? ""
            let body = line.text.hasPrefix("+") ? String(line.text.dropFirst()) : line.text
            return CompactDiffGutterEntry(lineNumberText: num, railSymbol: "+", displayCodeText: body)
        case .deletion:
            let num = line.oldLineNumber.map(String.init) ?? ""
            let body = line.text.hasPrefix("-") ? String(line.text.dropFirst()) : line.text
            return CompactDiffGutterEntry(lineNumberText: num, railSymbol: "-", displayCodeText: body)
        case .context:
            let num = (line.newLineNumber ?? line.oldLineNumber).map(String.init) ?? ""
            let body = line.text.hasPrefix(" ") ? String(line.text.dropFirst()) : line.text
            return CompactDiffGutterEntry(lineNumberText: num, railSymbol: " ", displayCodeText: body)
        case .hunkHeader, .meta:
            return CompactDiffGutterEntry(lineNumberText: "", railSymbol: "", displayCodeText: line.text)
        }
    }

    /// Flattens all hunks across files into an ordered navigation list for Hunk ↑/↓ controls.
    public static func flattenHunkTargets(files: [SessionDiffFile]) -> [DiffHunkNavTarget] {
        var targets: [DiffHunkNavTarget] = []
        for (fileIdx, file) in files.enumerated() {
            for (hunkIdx, hunk) in file.hunks.enumerated() {
                targets.append(
                    DiffHunkNavTarget(
                        id: hunk.id,
                        fileId: file.id,
                        filePath: file.path,
                        fileIndex: fileIdx,
                        hunkIndex: hunkIdx,
                        header: hunk.header
                    )
                )
            }
        }
        return targets
    }
}

// MARK: - 3. Race Arena Overview Comparison Matrix Helpers

public struct RaceOverviewMatrixRow: Identifiable, Sendable, Equatable {
    public var id: String { laneId }
    public let laneId: String
    public let laneIndex: Int
    public let displayLabel: String
    public let modelSummary: String?
    public let status: SessionRaceLaneStatus
    public let elapsedMs: Int64?
    public let elapsedFormatted: String
    public let totalTokens: Int
    public let tokensFormatted: String
    public let filesChanged: Int?
    public let additions: Int
    public let deletions: Int
    public let changesFormatted: String
    public let isFastest: Bool
    public let isMostTokenEfficient: Bool
    public let isWinner: Bool

    public init(
        laneId: String,
        laneIndex: Int,
        displayLabel: String,
        modelSummary: String?,
        status: SessionRaceLaneStatus,
        elapsedMs: Int64?,
        elapsedFormatted: String,
        totalTokens: Int,
        tokensFormatted: String,
        filesChanged: Int?,
        additions: Int,
        deletions: Int,
        changesFormatted: String,
        isFastest: Bool,
        isMostTokenEfficient: Bool,
        isWinner: Bool
    ) {
        self.laneId = laneId
        self.laneIndex = laneIndex
        self.displayLabel = displayLabel
        self.modelSummary = modelSummary
        self.status = status
        self.elapsedMs = elapsedMs
        self.elapsedFormatted = elapsedFormatted
        self.totalTokens = totalTokens
        self.tokensFormatted = tokensFormatted
        self.filesChanged = filesChanged
        self.additions = additions
        self.deletions = deletions
        self.changesFormatted = changesFormatted
        self.isFastest = isFastest
        self.isMostTokenEfficient = isMostTokenEfficient
        self.isWinner = isWinner
    }
}

public enum RaceOverviewMatrixBuilder {
    /// Builds a blind-mode-safe comparison matrix across all lanes of a race,
    /// tagging fastest elapsed time and lowest non-zero token usage when >= 2 lanes have telemetry.
    public static func build(for race: SessionRaceRecord) -> [RaceOverviewMatrixRow] {
        let sortedLanes = race.lanes.sorted { $0.laneIndex < $1.laneIndex }
        let validElapsed = sortedLanes.compactMap { lane -> Int64? in
            guard let ms = lane.elapsedMs, ms > 0 else { return nil }
            return ms
        }
        let minElapsed: Int64? = validElapsed.count >= 2 ? validElapsed.min() : nil

        let validTokens = sortedLanes.map(\.totalTokens).filter { $0 > 0 }
        let minTokens: Int? = validTokens.count >= 2 ? validTokens.min() : nil

        return sortedLanes.map { lane in
            let files = lane.filesChanged
            let add = lane.additions ?? 0
            let del = lane.deletions ?? 0
            let changesStr: String
            if let files {
                changesStr = "\(files)f +\(add)/-\(del)"
            } else {
                changesStr = "—"
            }
            let tokStr = lane.totalTokens > 0
                ? SessionUsageMetrics.formattedTokenCount(lane.totalTokens)
                : "0"
            return RaceOverviewMatrixRow(
                laneId: lane.laneId,
                laneIndex: lane.laneIndex,
                displayLabel: race.displayLaneLabel(for: lane),
                modelSummary: race.displayLaneModelSummary(for: lane),
                status: lane.status,
                elapsedMs: lane.elapsedMs,
                elapsedFormatted: lane.formattedElapsedDuration ?? "—",
                totalTokens: lane.totalTokens,
                tokensFormatted: tokStr,
                filesChanged: files,
                additions: add,
                deletions: del,
                changesFormatted: changesStr,
                isFastest: minElapsed != nil && lane.elapsedMs == minElapsed,
                isMostTokenEfficient: minTokens != nil && lane.totalTokens == minTokens,
                isWinner: lane.status == .winner
            )
        }
    }
}

// MARK: - 4. Memory Card Slug & Tag Helpers

public enum MemoryCardSlugHelper {
    /// Converts a human-readable title/summary into a valid Hub memory card key
    /// matching `^[a-z0-9][a-z0-9._-]{1,63}$`.
    public static func generateKey(from title: String, category: MemoryCardCategory? = nil) -> String {
        let lowered = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let words = lowered
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
        guard !words.isEmpty else { return "" }

        let body: String
        if let category, category != .unknown(category.rawValue) {
            let prefix = category.rawValue.lowercased()
            let joined = words.joined(separator: "-")
            if joined.hasPrefix("\(prefix).") || joined.hasPrefix("\(prefix)-") {
                body = joined
            } else {
                body = "\(prefix).\(joined)"
            }
        } else if words.count >= 2 {
            body = "\(words[0]).\(words.dropFirst().joined(separator: "-"))"
        } else {
            body = words[0]
        }

        let trimmed = String(body.prefix(64))
            .trimmingCharacters(in: CharacterSet(charactersIn: ".-_"))
        guard trimmed.count >= 2 else { return "" }
        return MemoryCardSummary.isValidKey(trimmed) ? trimmed : ""
    }

    /// Parses comma/space/hash-delimited `#tag` strings into normalized lowercase labels (max 8).
    public static func parseTags(from raw: String) -> [String] {
        let tokens = raw
            .replacingOccurrences(of: "#", with: " ")
            .replacingOccurrences(of: ",", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .map { token -> String in
                token
                    .lowercased()
                    .trimmingCharacters(in: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_")).inverted)
            }
            .filter { !$0.isEmpty }

        var seen: Set<String> = []
        var unique: [String] = []
        for t in tokens {
            let clamped = String(t.prefix(32))
            if !clamped.isEmpty && seen.insert(clamped).inserted {
                unique.append(clamped)
                if unique.count >= 8 { break }
            }
        }
        return unique
    }
}

// MARK: - 5. Git Ship (Commit & Non-Force Push) Models

public struct WorktreeCommitRequest: Encodable, Sendable, Equatable {
    public let worktreePath: String
    public let message: String
    public let stageAll: Bool

    public init(worktreePath: String, message: String, stageAll: Bool = true) {
        self.worktreePath = worktreePath
        self.message = message
        self.stageAll = stageAll
    }
}

public struct WorktreeCommitResult: Codable, Sendable, Equatable {
    public let commitSha: String
    public let shortSha: String
    public let branch: String
    public let summary: String

    public init(commitSha: String, shortSha: String, branch: String, summary: String) {
        self.commitSha = commitSha
        self.shortSha = shortSha
        self.branch = branch
        self.summary = summary
    }
}

public struct WorktreePushRequest: Encodable, Sendable, Equatable {
    public let worktreePath: String
    public let remote: String
    public let branch: String?
    public let setUpstream: Bool

    public init(
        worktreePath: String,
        remote: String = "origin",
        branch: String? = nil,
        setUpstream: Bool = true
    ) {
        self.worktreePath = worktreePath
        self.remote = remote
        self.branch = branch
        self.setUpstream = setUpstream
    }
}

public struct WorktreePushResult: Codable, Sendable, Equatable {
    public let remote: String
    public let branch: String
    public let summary: String

    public init(remote: String, branch: String, summary: String) {
        self.remote = remote
        self.branch = branch
        self.summary = summary
    }
}

public struct WorktreeCommitAndPushResult: Sendable, Equatable {
    public let commit: WorktreeCommitResult
    public let push: WorktreePushResult

    public init(commit: WorktreeCommitResult, push: WorktreePushResult) {
        self.commit = commit
        self.push = push
    }
}

public enum WorktreeShipError: LocalizedError, Sendable, Equatable {
    case missingNodeOrWorktree
    case emptyCommitMessage
    case forcePushForbidden
    case biometricCancelled(String)

    public var errorDescription: String? {
        switch self {
        case .missingNodeOrWorktree:
            return "Missing node or Git worktree path for this session."
        case .emptyCommitMessage:
            return "Please enter a commit message before committing."
        case .forcePushForbidden:
            return "Force push is forbidden for mobile safety."
        case .biometricCancelled(let reason):
            return reason
        }
    }
}
