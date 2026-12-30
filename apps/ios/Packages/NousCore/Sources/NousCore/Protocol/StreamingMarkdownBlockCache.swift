import Foundation

// MARK: - Bounded Block-Prefix Memoization for Streaming Markdown

/// Incrementally parses streaming Markdown by freezing completed top-level block prefixes at safe
/// block boundaries so earlier paragraphs, headings, tables, and closed code blocks are NEVER
/// re-parsed from byte 0 on every 50ms token delta.
public final class StreamingMarkdownPrefixParser {
    public private(set) var frozenPrefix: String = ""
    public private(set) var frozenBlocks: [MarkdownBlock] = []
    public private(set) var lastNormalizedText: String = ""
    public private(set) var lastBlocks: [MarkdownBlock] = []

    /// Diagnostic counters for performance verification & unit tests.
    public private(set) var fullParseCount: Int = 0
    public private(set) var incrementalTailParseCount: Int = 0
    public private(set) var exactHitCount: Int = 0

    public init() {}

    public func matchesStream(_ normalizedText: String) -> Bool {
        guard !normalizedText.isEmpty else { return false }
        if normalizedText == lastNormalizedText { return true }
        if !frozenPrefix.isEmpty && normalizedText.hasPrefix(frozenPrefix) { return true }
        if !lastNormalizedText.isEmpty && normalizedText.hasPrefix(lastNormalizedText) { return true }
        return false
    }

    public func parse(_ rawText: String) -> [MarkdownBlock] {
        let text = Self.normalizeLineEndings(rawText)
        guard !text.isEmpty else {
            reset()
            return []
        }

        if text == lastNormalizedText {
            exactHitCount += 1
            return lastBlocks
        }

        // Incremental fast path: text extends our frozen prefix (or monotonically extends the first block)
        let isMonotonicExtension = (!frozenPrefix.isEmpty && text.hasPrefix(frozenPrefix))
            || (!lastNormalizedText.isEmpty && text.hasPrefix(lastNormalizedText))
        if isMonotonicExtension {
            let suffix = frozenPrefix.isEmpty ? text : String(text[frozenPrefix.endIndex...])
            let splitIdx = Self.findLatestSafeSplitIndex(in: suffix)
            if splitIdx > suffix.startIndex {
                let newlyCompleted = String(suffix[..<splitIdx])
                let remainingTail = String(suffix[splitIdx...])
                let completedBlocks = Self.reindex(
                    MarkdownBlockParser.parse(newlyCompleted),
                    startingAt: frozenBlocks.count
                )
                frozenBlocks.append(contentsOf: completedBlocks)
                frozenPrefix += newlyCompleted

                let tailBlocks = Self.reindex(
                    MarkdownBlockParser.parse(remainingTail),
                    startingAt: frozenBlocks.count
                )
                incrementalTailParseCount += 1
                lastNormalizedText = text
                lastBlocks = frozenBlocks + tailBlocks
                return lastBlocks
            } else {
                let tailBlocks = Self.reindex(
                    MarkdownBlockParser.parse(suffix),
                    startingAt: frozenBlocks.count
                )
                incrementalTailParseCount += 1
                lastNormalizedText = text
                lastBlocks = frozenBlocks + tailBlocks
                return lastBlocks
            }
        }

        // First parse or diverged stream: compute initial frozen prefix + active tail
        reset()
        fullParseCount += 1
        let splitIdx = Self.findLatestSafeSplitIndex(in: text)
        if splitIdx > text.startIndex {
            frozenPrefix = String(text[..<splitIdx])
            frozenBlocks = MarkdownBlockParser.parse(frozenPrefix)
            let tail = String(text[splitIdx...])
            let tailBlocks = Self.reindex(
                MarkdownBlockParser.parse(tail),
                startingAt: frozenBlocks.count
            )
            lastNormalizedText = text
            lastBlocks = frozenBlocks + tailBlocks
            return lastBlocks
        } else {
            let parsed = MarkdownBlockParser.parse(text)
            lastNormalizedText = text
            lastBlocks = parsed
            return parsed
        }
    }

    public func reset() {
        frozenPrefix = ""
        frozenBlocks = []
        lastNormalizedText = ""
        lastBlocks = []
    }

    // MARK: - Safe Top-Level Block Boundary Scanner

    public static func normalizeLineEndings(_ raw: String) -> String {
        guard raw.contains("\r") else { return raw }
        return raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
    }

    /// Scans `text` in a single O(N) pass to find the latest index where splitting `text` into
    /// `text[..<idx]` and `text[idx...]` is guaranteed to produce the exact same top-level
    /// `[MarkdownBlock]` AST as parsing `text` wholesale.
    ///
    /// Never splits inside:
    /// - an open fenced code block (` ``` ` or `~~~`)
    /// - an open HTML comment (`<!-- ... -->`)
    /// - an open `<details>...</details>` block
    /// - a loose list or blockquote continuation
    static func findLatestSafeSplitIndex(in text: String) -> String.Index {
        guard !text.isEmpty else { return text.startIndex }

        // Collect line slices with their exact String.Index bounds in `text`
        struct LineSlice {
            let start: String.Index
            let end: String.Index // excludes trailing \n
            let text: Substring
        }

        var lines: [LineSlice] = []
        var cursor = text.startIndex
        while cursor < text.endIndex {
            if let nl = text[cursor...].firstIndex(of: "\n") {
                lines.append(LineSlice(start: cursor, end: nl, text: text[cursor..<nl]))
                cursor = text.index(after: nl)
            } else {
                lines.append(LineSlice(start: cursor, end: text.endIndex, text: text[cursor..<text.endIndex]))
                cursor = text.endIndex
            }
        }
        guard lines.count >= 2 else { return text.startIndex }

        var openFenceChar: Character? = nil
        var openFenceCount = 0
        var inHtmlComment = false
        var detailsDepth = 0
        var hasSeenNonBlank = false
        var latestSafeSplit = text.startIndex

        for i in 0..<lines.count {
            let lineStr = String(lines[i].text)
            let trimmed = lineStr.trimmingCharacters(in: .whitespaces)

            // 1. Inside an open fenced code block
            if let fenceChar = openFenceChar {
                if isFenceEnd(trimmed, markerChar: fenceChar, minCount: openFenceCount) {
                    openFenceChar = nil
                    openFenceCount = 0
                }
                continue
            }

            // 2. Inside an open multi-line HTML comment
            if inHtmlComment {
                if trimmed.contains("-->") {
                    inHtmlComment = false
                }
                continue
            }

            // 3. Blank line at top level (potential safe split boundary)
            if trimmed.isEmpty {
                if hasSeenNonBlank && detailsDepth == 0 {
                    // Find the next non-blank line after this blank line
                    var nextIdx = i + 1
                    while nextIdx < lines.count && lines[nextIdx].text.trimmingCharacters(in: .whitespaces).isEmpty {
                        nextIdx += 1
                    }
                    if nextIdx < lines.count {
                        let nextLine = String(lines[nextIdx].text)
                        if isSafeNewTopLevelBlockStart(nextLine) {
                            latestSafeSplit = lines[nextIdx].start
                        }
                    }
                }
                continue
            }

            hasSeenNonBlank = true

            // Check fence open
            if let fence = parseFenceOpen(trimmed) {
                openFenceChar = fence.char
                openFenceCount = fence.count
                continue
            }

            // Check HTML comment open
            if trimmed.hasPrefix("<!--") {
                if !trimmed.contains("-->") {
                    inHtmlComment = true
                }
                continue
            }

            // Track <details> ... </details> nesting depth
            if trimmed.range(of: "<details", options: .caseInsensitive) != nil {
                detailsDepth += countTagOccurrences(pattern: #"<details(?:\s+[^>]*)?>"#, in: trimmed)
            }
            if trimmed.range(of: "</details>", options: .caseInsensitive) != nil {
                detailsDepth = max(0, detailsDepth - countTagOccurrences(pattern: #"</details>"#, in: trimmed))
            }
        }

        return latestSafeSplit
    }

    private static func isSafeNewTopLevelBlockStart(_ line: String) -> Bool {
        // Reject indented lines (could be loose list item continuation or nested code block inside list)
        if line.first == " " || line.first == "\t" {
            return false
        }
        // Reject blockquote continuation
        if line.hasPrefix(">") {
            return false
        }
        // Reject list items (could be continuing a loose list across a blank line)
        if looksLikeListItemStart(line) {
            return false
        }
        return true
    }

    private static func looksLikeListItemStart(_ line: String) -> Bool {
        guard let first = line.first else { return false }
        if (first == "-" || first == "*" || first == "+"), line.count >= 2 {
            let second = line[line.index(after: line.startIndex)]
            if second == " " || second == "\t" {
                return true
            }
        }
        var digits = 0
        var idx = line.startIndex
        while idx < line.endIndex && line[idx].isNumber && digits < 5 {
            digits += 1
            idx = line.index(after: idx)
        }
        if digits > 0 && digits <= 4 && idx < line.endIndex {
            let rest = line[idx...]
            if rest.hasPrefix(". ") || rest.hasPrefix(") ") {
                return true
            }
        }
        return false
    }

    private static func parseFenceOpen(_ trimmed: String) -> (char: Character, count: Int)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        var count = 0
        for ch in trimmed {
            if ch == first { count += 1 } else { break }
        }
        guard count >= 3 else { return nil }
        let rest = trimmed.dropFirst(count)
        if first == "`" && rest.contains("`") { return nil }
        return (first, count)
    }

    private static func isFenceEnd(_ trimmed: String, markerChar: Character, minCount: Int) -> Bool {
        var count = 0
        for ch in trimmed {
            if ch == markerChar { count += 1 } else { return false }
        }
        return count >= minCount
    }

    private static func countTagOccurrences(pattern: String, in text: String) -> Int {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
            return 0
        }
        return regex.numberOfMatches(in: text, range: NSRange(text.startIndex..., in: text))
    }

    private static func reindex(_ blocks: [MarkdownBlock], startingAt offset: Int) -> [MarkdownBlock] {
        guard offset > 0 else { return blocks }
        return blocks.enumerated().map { idx, block in
            MarkdownBlock(id: offset + idx, kind: block.kind)
        }
    }
}

/// Bounded LRU pool of `StreamingMarkdownPrefixParser` instances (default max 8 active streams)
/// so main chat, Side Chat, and subagent live views all benefit from incremental prefix memoization
/// with strictly bounded memory.
@MainActor
public final class StreamingMarkdownBlockCache {
    public static let shared = StreamingMarkdownBlockCache(maxStreams: 8)

    public let maxStreams: Int
    private var slots: [StreamingMarkdownPrefixParser] = []

    public init(maxStreams: Int = 8) {
        self.maxStreams = max(1, maxStreams)
    }

    public func blocks(for rawText: String) -> [MarkdownBlock] {
        let normalized = StreamingMarkdownPrefixParser.normalizeLineEndings(rawText)
        guard !normalized.isEmpty else { return [] }

        if let idx = slots.firstIndex(where: { $0.matchesStream(normalized) }) {
            let parser = slots.remove(at: idx)
            slots.insert(parser, at: 0)
            return parser.parse(normalized)
        }

        let parser = StreamingMarkdownPrefixParser()
        let result = parser.parse(normalized)
        slots.insert(parser, at: 0)
        if slots.count > maxStreams {
            slots.removeLast(slots.count - maxStreams)
        }
        return result
    }

    public func resetAll() {
        slots.removeAll()
    }
}
