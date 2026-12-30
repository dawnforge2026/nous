import Foundation

// MARK: - Block-Level Markdown AST (Pure Foundation, Sendable, Testable)

public enum MarkdownTableAlignment: String, Sendable, Equatable {
    case leading
    case center
    case trailing
}

public enum MarkdownCalloutKind: String, Sendable, Equatable, CaseIterable {
    case note
    case tip
    case important
    case warning
    case caution
}

public struct MarkdownHeadingEntry: Sendable, Equatable, Identifiable {
    public let id: Int
    public let level: Int
    public let title: String

    public init(id: Int, level: Int, title: String) {
        self.id = id
        self.level = level
        self.title = title
    }
}

public struct MarkdownListItem: Sendable, Equatable, Identifiable {
    public let id: Int
    public let marker: String // "•", "◦", "▪", "1.", etc.
    public let isOrdered: Bool
    public let isChecked: Bool? // nil = normal item, false = [ ], true = [x]
    public let indentLevel: Int
    public let text: String
    public let nestedBlocks: [MarkdownBlock]

    public init(
        id: Int,
        marker: String,
        isOrdered: Bool,
        isChecked: Bool?,
        indentLevel: Int = 0,
        text: String,
        nestedBlocks: [MarkdownBlock] = []
    ) {
        self.id = id
        self.marker = marker
        self.isOrdered = isOrdered
        self.isChecked = isChecked
        self.indentLevel = indentLevel
        self.text = text
        self.nestedBlocks = nestedBlocks
    }
}

public enum MarkdownBlockKind: Sendable, Equatable {
    case heading(level: Int, text: String)
    case paragraph(text: String)
    case list(items: [MarkdownListItem])
    /// Simple single-paragraph blockquote (preserved for backward compatibility).
    case blockquote(text: String)
    /// Recursive structured blockquote containing headings, lists, code blocks, tables, or nested quotes.
    case blockquoteBlocks(blocks: [MarkdownBlock])
    /// GitHub-style alert callout (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`).
    case callout(kind: MarkdownCalloutKind, blocks: [MarkdownBlock])
    case thematicBreak
    case table(headers: [String], alignments: [MarkdownTableAlignment], rows: [[String]])
    case codeBlock(language: String, code: String)
    case inlineVisual(title: String, html: String)
    case details(summary: String, blocks: [MarkdownBlock])
    case outboundDraft(OutboundDraftCardData)

    /// Uniform accessor returning child blocks for both simple and recursive blockquotes.
    public var resolvedBlockquoteBlocks: [MarkdownBlock]? {
        switch self {
        case .blockquote(let text):
            return [MarkdownBlock(id: 0, kind: .paragraph(text: text))]
        case .blockquoteBlocks(let blocks):
            return blocks
        default:
            return nil
        }
    }
}

public struct MarkdownBlock: Sendable, Equatable, Identifiable {
    public let id: Int
    public let kind: MarkdownBlockKind

    public init(id: Int, kind: MarkdownBlockKind) {
        self.id = id
        self.kind = kind
    }
}

/// Deterministic block-level Markdown parser supporting H1–H6 headings,
/// unordered/ordered/checkbox nested & multi-line lists, recursive blockquotes,
/// `<details><summary>` disclosures, `<!-- OUTBOUND_DRAFT {...} -->` cards,
/// `<br>` normalization, thematic breaks, GFM pipe tables (with backtick-safe pipes
/// and 1-column flanked tables), and fenced code blocks (including streaming unclosed fences).
public enum MarkdownBlockParser {
    public static func parse(_ rawText: String) -> [MarkdownBlock] {
        let normalized = rawText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        var blocks: [MarkdownBlock] = []
        var nextId = 0
        var idx = 0

        func append(_ kind: MarkdownBlockKind) {
            blocks.append(MarkdownBlock(id: nextId, kind: kind))
            nextId += 1
        }

        while idx < lines.count {
            let line = lines[idx]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            // Skip blank lines
            if trimmed.isEmpty {
                idx += 1
                continue
            }

            // 1. Fenced code block (``` or ~~~)
            if let fence = parseFenceStart(trimmed) {
                idx += 1
                var codeLines: [String] = []
                while idx < lines.count {
                    let candidate = lines[idx]
                    let candidateTrimmed = candidate.trimmingCharacters(in: .whitespaces)
                    if isFenceEnd(candidateTrimmed, markerChar: fence.markerChar, minCount: fence.markerCount) {
                        idx += 1
                        break
                    }
                    codeLines.append(candidate)
                    idx += 1
                }
                let trimmedCode = trimLeadingBlankLines(codeLines).joined(separator: "\n")
                let lowerLang = fence.language.lowercased()
                if lowerLang == "nous-visual" || lowerLang == "html-visual" {
                    let resolvedTitle = fence.infoTitle.isEmpty ? "Interactive Visual" : fence.infoTitle
                    append(.inlineVisual(title: resolvedTitle, html: trimmedCode))
                } else {
                    append(.codeBlock(language: fence.language, code: trimmedCode))
                }
                continue
            }

            // 2. HTML comments & `<!-- OUTBOUND_DRAFT {...} -->` blocks (single or multi-line)
            if trimmed.hasPrefix("<!--") {
                var commentLines: [String] = [line]
                var endFound = trimmed.contains("-->")
                idx += 1
                while !endFound && idx < lines.count {
                    let next = lines[idx]
                    commentLines.append(next)
                    if next.contains("-->") {
                        endFound = true
                    }
                    idx += 1
                }
                let fullComment = commentLines.joined(separator: "\n")
                if let draft = extractOutboundDraftFromCommentBlock(fullComment) {
                    append(.outboundDraft(draft))
                }
                // Non-draft HTML comments are stripped cleanly; preserve any trailing text after `-->`
                if let closeRange = fullComment.range(of: "-->") {
                    let remainder = String(fullComment[closeRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !remainder.isEmpty {
                        let extraBlocks = parse(remainder)
                        for b in extraBlocks {
                            append(b.kind)
                        }
                    }
                }
                continue
            }

            // 3. `<details><summary>...</summary>...</details>` disclosure block
            if isDetailsOpenLine(trimmed) {
                let consumed = consumeDetailsBlock(lines: lines, startIndex: idx)
                idx = consumed.nextIndex
                if let details = consumed.block {
                    append(details)
                    continue
                }
            }

            // 4. Thematic break (---, ***, ___)
            if isThematicBreak(trimmed) {
                append(.thematicBreak)
                idx += 1
                continue
            }

            // 5. ATX Heading (H1 to H6, stripping optional trailing `#`s)
            if let heading = parseHeading(trimmed) {
                let cleanHeading = normalizeBrTags(stripInlineHtmlComments(heading.text))
                append(.heading(level: heading.level, text: cleanHeading))
                idx += 1
                continue
            }

            // 6. GFM Pipe Table (header row + separator row; supports 1-column flanked tables)
            if idx + 1 < lines.count,
               let headerCells = parseTableRow(line),
               let alignments = parseTableSeparator(lines[idx + 1], expectedColumns: headerCells.count) {
                idx += 2
                let cleanHeaders = headerCells.map { normalizeBrTags(stripInlineHtmlComments($0)) }
                var rows: [[String]] = []
                while idx < lines.count {
                    let rowLine = lines[idx]
                    let rowTrimmed = rowLine.trimmingCharacters(in: .whitespaces)
                    if rowTrimmed.isEmpty || !rowTrimmed.contains("|") {
                        break
                    }
                    if let cells = parseTableRow(rowLine) {
                        var padded = cells.map { normalizeBrTags(stripInlineHtmlComments($0)) }
                        while padded.count < cleanHeaders.count { padded.append("") }
                        if padded.count > cleanHeaders.count {
                            padded = Array(padded.prefix(cleanHeaders.count))
                        }
                        rows.append(padded)
                        idx += 1
                    } else {
                        break
                    }
                }
                append(.table(headers: cleanHeaders, alignments: alignments, rows: rows))
                continue
            }

            // 7. Recursive Blockquote (> ...) & GitHub Alert Callouts (> [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION])
            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while idx < lines.count {
                    let qTrim = lines[idx].trimmingCharacters(in: .whitespaces)
                    guard qTrim.hasPrefix(">") else { break }
                    var content = String(qTrim.dropFirst())
                    if content.hasPrefix(" ") { content = String(content.dropFirst()) }
                    quoteLines.append(content)
                    idx += 1
                }
                if let callout = parseGitHubCallout(from: quoteLines) {
                    append(.callout(kind: callout.kind, blocks: callout.blocks))
                } else {
                    let innerRaw = quoteLines.joined(separator: "\n")
                    let innerBlocks = parse(innerRaw)
                    if innerBlocks.count == 1, case .paragraph(let text) = innerBlocks[0].kind {
                        append(.blockquote(text: text))
                    } else if innerBlocks.isEmpty {
                        append(.blockquote(text: innerRaw))
                    } else {
                        append(.blockquoteBlocks(blocks: innerBlocks))
                    }
                }
                continue
            }

            // 8. Lists (unordered, ordered, checkbox, nested indentation stack, multi-line & loose items)
            if parseListItemHeader(line) != nil {
                let parsedList = consumeList(lines: lines, startIndex: idx)
                idx = parsedList.nextIndex
                append(.list(items: parsedList.items))
                continue
            }

            // 9. Paragraph (accumulate until next blank line or block boundary)
            var paraLines: [String] = [line]
            idx += 1
            while idx < lines.count {
                let nextLine = lines[idx]
                let nextTrim = nextLine.trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty
                    || parseFenceStart(nextTrim) != nil
                    || nextTrim.hasPrefix("<!--")
                    || isDetailsOpenLine(nextTrim)
                    || isThematicBreak(nextTrim)
                    || parseHeading(nextTrim) != nil
                    || nextTrim.hasPrefix(">")
                    || parseListItemHeader(nextLine) != nil
                {
                    break
                }
                if idx + 1 < lines.count,
                   let hCells = parseTableRow(nextLine),
                   parseTableSeparator(lines[idx + 1], expectedColumns: hCells.count) != nil {
                    break
                }
                paraLines.append(nextLine)
                idx += 1
            }
            let joined = paraLines.joined(separator: "\n")
            let extracted = splitInlineOutboundDraftsFromParagraph(joined)
            for chunk in extracted {
                switch chunk {
                case .draft(let draft):
                    append(.outboundDraft(draft))
                case .prose(let prose):
                    let cleaned = normalizeBrTags(stripInlineHtmlComments(prose))
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !cleaned.isEmpty {
                        append(.paragraph(text: cleaned))
                    }
                }
            }
        }

        return blocks
    }

    // MARK: - Heading Extraction (Document Outline / TOC)

    /// Extracts ATX headings from parsed Markdown blocks with inline formatting stripped
    /// so the Document Outline / TOC displays crisp readable section titles.
    public static func extractHeadings(from blocks: [MarkdownBlock]) -> [MarkdownHeadingEntry] {
        var entries: [MarkdownHeadingEntry] = []
        for block in blocks {
            if case .heading(let level, let rawText) = block.kind {
                let cleanTitle = stripInlineMarkdownForOutline(rawText)
                if !cleanTitle.isEmpty {
                    entries.append(MarkdownHeadingEntry(id: block.id, level: level, title: cleanTitle))
                }
            }
        }
        return entries
    }

    private static func stripInlineMarkdownForOutline(_ text: String) -> String {
        var out = text
        // Convert [label](url) -> label
        out = out.replacingOccurrences(
            of: #"\[([^\]]+)\]\([^)]+\)"#,
            with: "$1",
            options: .regularExpression
        )
        // Strip backticks, bold/italic/strikethrough markers
        out = out.replacingOccurrences(of: "`", with: "")
        out = out.replacingOccurrences(of: "**", with: "")
        out = out.replacingOccurrences(of: "__", with: "")
        out = out.replacingOccurrences(of: "~~", with: "")
        out = out.replacingOccurrences(of: "*", with: "")
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - GitHub Alert Callout Parser

    private static let githubCalloutMarkerRegex = try! NSRegularExpression(
        pattern: #"^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$"#,
        options: [.caseInsensitive]
    )

    private static func parseGitHubCallout(
        from quoteLines: [String]
    ) -> (kind: MarkdownCalloutKind, blocks: [MarkdownBlock])? {
        guard let firstNonEmptyIdx = quoteLines.firstIndex(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }) else {
            return nil
        }
        let firstLine = quoteLines[firstNonEmptyIdx].trimmingCharacters(in: .whitespaces)
        let nsFirst = firstLine as NSString
        guard let match = githubCalloutMarkerRegex.firstMatch(
            in: firstLine,
            range: NSRange(location: 0, length: nsFirst.length)
        ),
              match.numberOfRanges >= 2,
              let kindRange = Range(match.range(at: 1), in: firstLine),
              let kind = MarkdownCalloutKind(rawValue: String(firstLine[kindRange]).lowercased()) else {
            return nil
        }

        var bodyLines: [String] = []
        if match.numberOfRanges >= 3,
           match.range(at: 2).location != NSNotFound,
           let tailRange = Range(match.range(at: 2), in: firstLine) {
            let tail = String(firstLine[tailRange]).trimmingCharacters(in: .whitespaces)
            if !tail.isEmpty {
                bodyLines.append(tail)
            }
        }
        if firstNonEmptyIdx + 1 < quoteLines.count {
            bodyLines.append(contentsOf: quoteLines[(firstNonEmptyIdx + 1)...])
        }
        let bodyRaw = bodyLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let innerBlocks = bodyRaw.isEmpty ? [] : parse(bodyRaw)
        return (kind, innerBlocks)
    }

    // MARK: - Inline HTML Normalization Helpers

    /// Converts `<br>`, `<br/>`, `<br />` (case-insensitive) outside backtick inline code spans into `\n`.
    public static func normalizeBrTags(_ text: String) -> String {
        guard text.range(of: "<br", options: .caseInsensitive) != nil else {
            return text
        }
        return transformOutsideInlineCode(text) { segment in
            segment.replacingOccurrences(
                of: #"<br\s*/?>"#,
                with: "\n",
                options: [.regularExpression, .caseInsensitive]
            )
        }
    }

    /// Strips standard HTML comments `<!-- ... -->` outside backtick inline code spans.
    private static func stripInlineHtmlComments(_ text: String) -> String {
        guard text.contains("<!--") else { return text }
        return transformOutsideInlineCode(text) { segment in
            segment.replacingOccurrences(
                of: #"<!--[\s\S]*?-->"#,
                with: "",
                options: .regularExpression
            )
        }
    }

    private static func transformOutsideInlineCode(_ text: String, transform: (String) -> String) -> String {
        let chars = Array(text)
        let count = chars.count
        var i = 0
        var plainBuf = ""
        var output = ""

        while i < count {
            if chars[i] == "`" {
                if !plainBuf.isEmpty {
                    output += transform(plainBuf)
                    plainBuf = ""
                }
                var ticks = 0
                let openStart = i
                while i < count && chars[i] == "`" {
                    ticks += 1
                    i += 1
                }
                // Find matching closing run of `ticks` backticks
                var closeIdx: Int? = nil
                var j = i
                while j < count {
                    if chars[j] == "`" {
                        var closeTicks = 0
                        let runStart = j
                        while j < count && chars[j] == "`" {
                            closeTicks += 1
                            j += 1
                        }
                        if closeTicks == ticks {
                            closeIdx = j
                            break
                        }
                        _ = runStart
                    } else {
                        j += 1
                    }
                }
                if let end = closeIdx {
                    output += String(chars[openStart..<end])
                    i = end
                } else {
                    // Unclosed backticks: treat literally
                    plainBuf += String(chars[openStart..<i])
                }
            } else {
                plainBuf.append(chars[i])
                i += 1
            }
        }
        if !plainBuf.isEmpty {
            output += transform(plainBuf)
        }
        return output
    }

    private enum ParagraphChunk {
        case prose(String)
        case draft(OutboundDraftCardData)
    }

    private static func splitInlineOutboundDraftsFromParagraph(_ text: String) -> [ParagraphChunk] {
        guard text.contains("OUTBOUND_DRAFT"),
              let regex = try? NSRegularExpression(pattern: #"<!--\s*OUTBOUND_DRAFT\b([\s\S]*?)-->"#) else {
            return [.prose(text)]
        }

        // Preserve inline code spans from draft extraction
        var chunks: [ParagraphChunk] = []
        let segments = splitByInlineCodeSpans(text)
        var proseAcc = ""

        func flushProse() {
            if !proseAcc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                chunks.append(.prose(proseAcc))
            }
            proseAcc = ""
        }

        for seg in segments {
            if seg.isCode {
                proseAcc += seg.text
                continue
            }
            let ns = seg.text as NSString
            let matches = regex.matches(in: seg.text, range: NSRange(location: 0, length: ns.length))
            if matches.isEmpty {
                proseAcc += seg.text
                continue
            }
            var cursor = 0
            for m in matches {
                if m.range.location > cursor {
                    proseAcc += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
                }
                let inner = m.numberOfRanges >= 2 ? ns.substring(with: m.range(at: 1)) : ""
                if let draft = AssistantDirectiveParser.parseOutboundDraftJSON(inner) {
                    flushProse()
                    chunks.append(.draft(draft))
                } else {
                    proseAcc += ns.substring(with: m.range)
                }
                cursor = m.range.location + m.range.length
            }
            if cursor < ns.length {
                proseAcc += ns.substring(from: cursor)
            }
        }
        flushProse()
        return chunks
    }

    private static func splitByInlineCodeSpans(_ text: String) -> [(text: String, isCode: Bool)] {
        guard text.contains("`") else { return [(text, false)] }
        let chars = Array(text)
        let count = chars.count
        var i = 0
        var buf = ""
        var out: [(String, Bool)] = []
        while i < count {
            if chars[i] == "`" {
                if !buf.isEmpty {
                    out.append((buf, false))
                    buf = ""
                }
                let start = i
                var ticks = 0
                while i < count && chars[i] == "`" { ticks += 1; i += 1 }
                var j = i
                var closedEnd: Int? = nil
                while j < count {
                    if chars[j] == "`" {
                        var c = 0
                        while j < count && chars[j] == "`" { c += 1; j += 1 }
                        if c == ticks { closedEnd = j; break }
                    } else {
                        j += 1
                    }
                }
                if let end = closedEnd {
                    out.append((String(chars[start..<end]), true))
                    i = end
                } else {
                    buf += String(chars[start..<i])
                }
            } else {
                buf.append(chars[i])
                i += 1
            }
        }
        if !buf.isEmpty { out.append((buf, false)) }
        return out
    }

    private static func extractOutboundDraftFromCommentBlock(_ fullComment: String) -> OutboundDraftCardData? {
        guard let regex = try? NSRegularExpression(pattern: #"<!--\s*OUTBOUND_DRAFT\b([\s\S]*?)-->"#),
              let match = regex.firstMatch(in: fullComment, range: NSRange(fullComment.startIndex..., in: fullComment)),
              match.numberOfRanges >= 2,
              let range = Range(match.range(at: 1), in: fullComment) else {
            return nil
        }
        return AssistantDirectiveParser.parseOutboundDraftJSON(String(fullComment[range]))
    }

    // MARK: - Details Disclosure Block

    private static func isDetailsOpenLine(_ trimmed: String) -> Bool {
        trimmed.range(of: #"^<details(?:\s+[^>]*)?>"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func consumeDetailsBlock(
        lines: [String],
        startIndex: Int
    ) -> (block: MarkdownBlockKind?, nextIndex: Int) {
        var collected: [String] = []
        var idx = startIndex
        var depth = 0
        var foundClose = false

        while idx < lines.count {
            let line = lines[idx]
            collected.append(line)
            let opens = countMatches(#"<details(?:\s+[^>]*)?>"#, in: line)
            let closes = countMatches(#"</details>"#, in: line)
            depth += opens - closes
            idx += 1
            if depth <= 0 {
                foundClose = true
                break
            }
        }

        guard foundClose else {
            return (nil, startIndex)
        }

        var full = collected.joined(separator: "\n")
        // Strip outer <details ...> and </details>
        full = full.replacingOccurrences(
            of: #"^\s*<details(?:\s+[^>]*)?>"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        full = full.replacingOccurrences(
            of: #"</details>\s*$"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )

        var summary = "Details"
        if let regex = try? NSRegularExpression(pattern: #"<summary(?:\s+[^>]*)?>([\s\S]*?)</summary>"#, options: [.caseInsensitive]),
           let match = regex.firstMatch(in: full, range: NSRange(full.startIndex..., in: full)),
           match.numberOfRanges >= 2,
           let sumRange = Range(match.range(at: 1), in: full),
           let fullRange = Range(match.range, in: full) {
            let extracted = String(full[sumRange])
                .replacingOccurrences(of: #"<[^>]+>"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !extracted.isEmpty {
                summary = extracted
            }
            full.removeSubrange(fullRange)
        }

        let innerBlocks = parse(full.trimmingCharacters(in: .whitespacesAndNewlines))
        return (.details(summary: summary, blocks: innerBlocks), idx)
    }

    private static func countMatches(_ pattern: String, in text: String) -> Int {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
            return 0
        }
        return regex.numberOfMatches(in: text, range: NSRange(text.startIndex..., in: text))
    }

    // MARK: - Block Matchers

    private static func parseFenceStart(_ trimmed: String) -> (markerChar: Character, markerCount: Int, language: String, infoTitle: String)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        var count = 0
        for ch in trimmed {
            if ch == first { count += 1 } else { break }
        }
        guard count >= 3 else { return nil }
        let rest = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
        if first == "`" && rest.contains("`") { return nil }
        if let spaceIdx = rest.firstIndex(where: { $0.isWhitespace }) {
            let lang = String(rest[..<spaceIdx])
            let title = String(rest[spaceIdx...]).trimmingCharacters(in: .whitespaces)
            return (first, count, lang, title)
        }
        return (first, count, rest, "")
    }

    private static func isFenceEnd(_ trimmed: String, markerChar: Character, minCount: Int) -> Bool {
        var count = 0
        for ch in trimmed {
            if ch == markerChar { count += 1 } else { return false }
        }
        return count >= minCount
    }

    private static func trimLeadingBlankLines(_ codeLines: [String]) -> [String] {
        var start = 0
        while start < codeLines.count && codeLines[start].trimmingCharacters(in: .whitespaces).isEmpty {
            start += 1
        }
        return start < codeLines.count ? Array(codeLines[start...]) : []
    }

    private static func isThematicBreak(_ trimmed: String) -> Bool {
        let stripped = trimmed.replacingOccurrences(of: " ", with: "")
        guard stripped.count >= 3, let first = stripped.first else { return false }
        guard first == "-" || first == "*" || first == "_" else { return false }
        return stripped.allSatisfy { $0 == first }
    }

    private static func parseHeading(_ trimmed: String) -> (level: Int, text: String)? {
        guard trimmed.hasPrefix("#") else { return nil }
        var level = 0
        for ch in trimmed {
            if ch == "#" { level += 1 } else { break }
        }
        guard level >= 1 && level <= 6 else { return nil }
        let remainder = trimmed.dropFirst(level)
        guard remainder.first == " " || remainder.first == "\t" else { return nil }
        var text = String(remainder).trimmingCharacters(in: .whitespaces)
        // Strip optional CommonMark closing `#` sequence preceded by whitespace
        if let closingRange = text.range(of: #"[ \t]+#+$"#, options: .regularExpression) {
            text = String(text[..<closingRange.lowerBound]).trimmingCharacters(in: .whitespaces)
        }
        guard !text.isEmpty else { return nil }
        return (level, text)
    }

    // MARK: - List Parsing (Indent Stack, Multi-Line Continuation, Loose Lists & Nested Code Blocks)

    private struct RawListItemHeader {
        let leadingSpaces: Int
        let contentIndent: Int
        let isOrdered: Bool
        let orderedMarker: String?
        let isChecked: Bool?
        let firstLineText: String
    }

    private static func bulletMarker(for indentLevel: Int) -> String {
        switch indentLevel {
        case 0: return "•"
        case 1: return "◦"
        default: return "▪"
        }
    }

    private static func countLeadingSpaces(_ line: String) -> Int {
        var spaces = 0
        for ch in line {
            if ch == " " { spaces += 1 }
            else if ch == "\t" { spaces += 2 }
            else { break }
        }
        return spaces
    }

    private static func parseListItemHeader(_ line: String) -> RawListItemHeader? {
        let leadingSpaces = countLeadingSpaces(line)
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return nil }

        // Avoid mistaking thematic breaks (`---`, `***`) for list items
        if isThematicBreak(trimmed) { return nil }

        // Unordered: - , * , +
        if let first = trimmed.first, (first == "-" || first == "*" || first == "+"),
           trimmed.count >= 2 {
            let afterMarker = trimmed.dropFirst()
            if afterMarker.first == " " || afterMarker.first == "\t" {
                let body = String(afterMarker).trimmingCharacters(in: .whitespaces)
                let contentIndent = leadingSpaces + 2
                if body.hasPrefix("[ ] ") {
                    return RawListItemHeader(
                        leadingSpaces: leadingSpaces,
                        contentIndent: contentIndent,
                        isOrdered: false,
                        orderedMarker: nil,
                        isChecked: false,
                        firstLineText: String(body.dropFirst(4))
                    )
                } else if body.hasPrefix("[x] ") || body.hasPrefix("[X] ") {
                    return RawListItemHeader(
                        leadingSpaces: leadingSpaces,
                        contentIndent: contentIndent,
                        isOrdered: false,
                        orderedMarker: nil,
                        isChecked: true,
                        firstLineText: String(body.dropFirst(4))
                    )
                }
                return RawListItemHeader(
                    leadingSpaces: leadingSpaces,
                    contentIndent: contentIndent,
                    isOrdered: false,
                    orderedMarker: nil,
                    isChecked: nil,
                    firstLineText: body
                )
            }
        }

        // Ordered: 1. item or 1) item
        var digitCount = 0
        for ch in trimmed {
            if ch.isNumber { digitCount += 1 } else { break }
        }
        if digitCount > 0 && digitCount <= 4 {
            let afterDigits = trimmed.dropFirst(digitCount)
            if afterDigits.hasPrefix(". ") || afterDigits.hasPrefix(") ") {
                let numStr = String(trimmed.prefix(digitCount))
                let body = String(afterDigits.dropFirst(2)).trimmingCharacters(in: .whitespaces)
                return RawListItemHeader(
                    leadingSpaces: leadingSpaces,
                    contentIndent: leadingSpaces + digitCount + 2,
                    isOrdered: true,
                    orderedMarker: "\(numStr).",
                    isChecked: nil,
                    firstLineText: body
                )
            }
        }

        return nil
    }

    private static func consumeList(
        lines: [String],
        startIndex: Int
    ) -> (items: [MarkdownListItem], nextIndex: Int) {
        var items: [MarkdownListItem] = []
        var indentStack: [Int] = []
        var idx = startIndex
        var itemId = 0

        func resolveIndentLevel(for leadingSpaces: Int) -> Int {
            while let last = indentStack.last, leadingSpaces < last {
                indentStack.removeLast()
            }
            if let last = indentStack.last {
                if leadingSpaces > last {
                    indentStack.append(leadingSpaces)
                }
            } else {
                indentStack.append(leadingSpaces)
            }
            return min(3, max(0, indentStack.count - 1))
        }

        while idx < lines.count {
            let line = lines[idx]
            guard let header = parseListItemHeader(line) else { break }

            let indentLevel = resolveIndentLevel(for: header.leadingSpaces)
            let marker = header.isOrdered ? (header.orderedMarker ?? "1.") : bulletMarker(for: indentLevel)
            var textLines: [String] = [header.firstLineText]
            var nestedBlocks: [MarkdownBlock] = []
            idx += 1

            // Gather continuation lines & nested indented fenced code blocks for this item
            while idx < lines.count {
                let nextLine = lines[idx]
                let nextTrim = nextLine.trimmingCharacters(in: .whitespaces)

                if nextTrim.isEmpty {
                    // Look ahead past single/multiple blank lines to see if this is a loose list
                    // or an indented nested block belonging to the current item
                    var look = idx
                    while look < lines.count && lines[look].trimmingCharacters(in: .whitespaces).isEmpty {
                        look += 1
                    }
                    guard look < lines.count else {
                        idx = look
                        break
                    }
                    let afterBlank = lines[look]
                    let afterBlankSpaces = countLeadingSpaces(afterBlank)
                    let afterBlankTrim = afterBlank.trimmingCharacters(in: .whitespaces)

                    if parseListItemHeader(afterBlank) != nil {
                        // Loose list: advance to the next list item
                        idx = look
                        break
                    }
                    // Indented fenced code block or blockquote under this list item
                    if afterBlankSpaces >= max(2, header.leadingSpaces) {
                        if let fence = parseFenceStart(afterBlankTrim) {
                            idx = look + 1
                            var codeLines: [String] = []
                            while idx < lines.count {
                                let cand = lines[idx]
                                let candTrim = cand.trimmingCharacters(in: .whitespaces)
                                if isFenceEnd(candTrim, markerChar: fence.markerChar, minCount: fence.markerCount) {
                                    idx += 1
                                    break
                                }
                                codeLines.append(stripIndent(cand, maxSpaces: afterBlankSpaces))
                                idx += 1
                            }
                            let trimmedCode = trimLeadingBlankLines(codeLines).joined(separator: "\n")
                            nestedBlocks.append(
                                MarkdownBlock(id: nestedBlocks.count, kind: .codeBlock(language: fence.language, code: trimmedCode))
                            )
                            continue
                        }
                        if afterBlankTrim.hasPrefix(">") {
                            idx = look
                            var qLines: [String] = []
                            while idx < lines.count {
                                let qt = lines[idx].trimmingCharacters(in: .whitespaces)
                                guard qt.hasPrefix(">") else { break }
                                var qContent = String(qt.dropFirst())
                                if qContent.hasPrefix(" ") { qContent = String(qContent.dropFirst()) }
                                qLines.append(qContent)
                                idx += 1
                            }
                            let innerBlocks = parse(qLines.joined(separator: "\n"))
                            if innerBlocks.count == 1, case .paragraph(let qt) = innerBlocks[0].kind {
                                nestedBlocks.append(MarkdownBlock(id: nestedBlocks.count, kind: .blockquote(text: qt)))
                            } else if !innerBlocks.isEmpty {
                                nestedBlocks.append(MarkdownBlock(id: nestedBlocks.count, kind: .blockquoteBlocks(blocks: innerBlocks)))
                            }
                            continue
                        }
                    }
                    // Blank line followed by non-list top-level block ends the list
                    break
                }

                // Another list item begins
                if parseListItemHeader(nextLine) != nil {
                    break
                }

                let nextSpaces = countLeadingSpaces(nextLine)

                // Indented fenced code block directly under this item (no blank line)
                if nextSpaces >= max(2, header.leadingSpaces), let fence = parseFenceStart(nextTrim) {
                    idx += 1
                    var codeLines: [String] = []
                    while idx < lines.count {
                        let cand = lines[idx]
                        let candTrim = cand.trimmingCharacters(in: .whitespaces)
                        if isFenceEnd(candTrim, markerChar: fence.markerChar, minCount: fence.markerCount) {
                            idx += 1
                            break
                        }
                        codeLines.append(stripIndent(cand, maxSpaces: nextSpaces))
                        idx += 1
                    }
                    let trimmedCode = trimLeadingBlankLines(codeLines).joined(separator: "\n")
                    nestedBlocks.append(
                        MarkdownBlock(id: nestedBlocks.count, kind: .codeBlock(language: fence.language, code: trimmedCode))
                    )
                    continue
                }

                // Stop if top-level block boundary starts
                if parseFenceStart(nextTrim) != nil
                    || isThematicBreak(nextTrim)
                    || parseHeading(nextTrim) != nil
                    || nextTrim.hasPrefix(">")
                    || nextTrim.hasPrefix("<!--")
                    || isDetailsOpenLine(nextTrim)
                {
                    break
                }
                if idx + 1 < lines.count,
                   let hCells = parseTableRow(nextLine),
                   parseTableSeparator(lines[idx + 1], expectedColumns: hCells.count) != nil {
                    break
                }

                // Continuation line belonging to this item
                if nextSpaces >= max(2, header.leadingSpaces + 1) {
                    textLines.append(nextTrim)
                    idx += 1
                } else {
                    break
                }
            }

            let combinedText = normalizeBrTags(stripInlineHtmlComments(textLines.joined(separator: "\n")))
            items.append(
                MarkdownListItem(
                    id: itemId,
                    marker: marker,
                    isOrdered: header.isOrdered,
                    isChecked: header.isChecked,
                    indentLevel: indentLevel,
                    text: combinedText,
                    nestedBlocks: nestedBlocks
                )
            )
            itemId += 1
        }

        return (items, idx)
    }

    private static func stripIndent(_ line: String, maxSpaces: Int) -> String {
        var removed = 0
        var i = line.startIndex
        while i < line.endIndex && removed < maxSpaces {
            let ch = line[i]
            if ch == " " {
                removed += 1
                i = line.index(after: i)
            } else if ch == "\t" {
                removed += 2
                i = line.index(after: i)
            } else {
                break
            }
        }
        return String(line[i...])
    }

    // MARK: - GFM Pipe Table Parser (Backtick-Safe Pipes + 1-Column Flanked Tables)

    private static func parseTableRow(_ line: String) -> [String]? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("|") else { return nil }

        let startsWithPipe = trimmed.hasPrefix("|")
        let endsWithUnescapedPipe = trimmed.hasSuffix("|") && !trimmed.hasSuffix("\\|")
        let isFlanked = startsWithPipe && endsWithUnescapedPipe

        var inner = trimmed
        if startsWithPipe { inner = String(inner.dropFirst()) }
        if endsWithUnescapedPipe && !inner.isEmpty { inner = String(inner.dropLast()) }

        var cells: [String] = []
        var current = ""
        let chars = Array(inner)
        let count = chars.count
        var i = 0
        var escaped = false
        var activeCodeTicks = 0

        while i < count {
            let ch = chars[i]
            if escaped {
                current.append(ch)
                escaped = false
                i += 1
                continue
            }
            if ch == "\\" && activeCodeTicks == 0 {
                if i + 1 < count && chars[i + 1] == "|" {
                    escaped = true
                    i += 1
                    continue
                }
                current.append(ch)
                i += 1
                continue
            }
            if ch == "`" {
                var ticks = 0
                let runStart = i
                while i < count && chars[i] == "`" {
                    ticks += 1
                    i += 1
                }
                current.append(contentsOf: chars[runStart..<i])
                if activeCodeTicks == 0 {
                    activeCodeTicks = ticks
                } else if activeCodeTicks == ticks {
                    activeCodeTicks = 0
                }
                continue
            }
            if ch == "|" && activeCodeTicks == 0 {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
                i += 1
                continue
            }
            current.append(ch)
            i += 1
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))

        if isFlanked {
            guard cells.count >= 1 else { return nil }
        } else {
            guard cells.count >= 2 else { return nil }
        }
        return cells
    }

    private static func parseTableSeparator(_ line: String, expectedColumns: Int) -> [MarkdownTableAlignment]? {
        guard let cells = parseTableRow(line), cells.count == expectedColumns else { return nil }
        var alignments: [MarkdownTableAlignment] = []
        for cell in cells {
            let c = cell.trimmingCharacters(in: .whitespaces)
            guard !c.isEmpty else { return nil }
            let leftColon = c.hasPrefix(":")
            let rightColon = c.hasSuffix(":")
            let dashes = c.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard dashes.count >= 1, dashes.allSatisfy({ $0 == "-" }) else { return nil }
            if leftColon && rightColon {
                alignments.append(.center)
            } else if rightColon {
                alignments.append(.trailing)
            } else {
                alignments.append(.leading)
            }
        }
        return alignments
    }
}

// MARK: - Lightweight Multi-Language Syntax Tokenizer

public enum CodeTokenKind: Sendable, Equatable {
    case plain
    case keyword
    case string
    case comment
    case number
    case typeName
    case property
    case diffAdded
    case diffRemoved
    case diffHunk
}

public struct CodeToken: Sendable, Equatable {
    public let kind: CodeTokenKind
    public let text: String

    public init(kind: CodeTokenKind, text: String) {
        self.kind = kind
        self.text = text
    }
}

/// Zero-dependency syntax tokenizer for Calm Precision code blocks across
/// Swift, TypeScript/JavaScript, Python, Rust, Go, Bash/Shell, JSON, SQL,
/// Diff, YAML, TOML, HTML/XML, CSS, C/C++, Java/Kotlin, and Markdown.
public enum CodeSyntaxTokenizer {
    private static let swiftKeywords: Set<String> = [
        "actor", "as", "async", "await", "break", "case", "catch", "class", "continue",
        "default", "defer", "do", "else", "enum", "extension", "false", "for", "func",
        "guard", "if", "import", "in", "init", "inout", "internal", "is", "let", "mutating",
        "nil", "nonisolated", "private", "protocol", "public", "repeat", "return", "self",
        "Self", "some", "static", "struct", "super", "switch", "throw", "throws", "true",
        "try", "typealias", "var", "where", "while",
    ]
    private static let tsKeywords: Set<String> = [
        "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
        "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally",
        "for", "from", "function", "if", "implements", "import", "in", "instanceof", "interface",
        "let", "new", "null", "of", "private", "protected", "public", "readonly", "return",
        "static", "super", "switch", "this", "throw", "true", "try", "type", "typeof",
        "undefined", "var", "void", "while", "yield",
    ]
    private static let pythonKeywords: Set<String> = [
        "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
        "elif", "else", "except", "False", "finally", "for", "from", "global", "if", "import",
        "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return",
        "True", "try", "while", "with", "yield",
    ]
    private static let rustKeywords: Set<String> = [
        "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
        "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod",
        "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super",
        "trait", "true", "type", "unsafe", "use", "where", "while",
    ]
    private static let goKeywords: Set<String> = [
        "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
        "false", "for", "func", "go", "goto", "if", "import", "interface", "map", "nil",
        "package", "range", "return", "select", "struct", "switch", "true", "type", "var",
    ]
    private static let bashKeywords: Set<String> = [
        "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if",
        "in", "local", "readonly", "return", "set", "then", "trap", "unset", "until", "while",
    ]
    private static let sqlKeywords: Set<String> = [
        "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
        "CREATE", "TABLE", "INDEX", "IF", "NOT", "EXISTS", "PRIMARY", "KEY", "ORDER", "BY",
        "GROUP", "LIMIT", "OFFSET", "JOIN", "LEFT", "INNER", "ON", "AND", "OR", "AS", "NULL",
        "BEGIN", "IMMEDIATE", "COMMIT", "ROLLBACK", "PRAGMA", "DESC", "ASC",
    ]
    private static let cppKeywords: Set<String> = [
        "alignas", "alignof", "auto", "bool", "break", "case", "catch", "char", "class",
        "const", "constexpr", "continue", "default", "delete", "do", "double", "else", "enum",
        "explicit", "extern", "false", "float", "for", "friend", "goto", "if", "inline", "int",
        "long", "mutable", "namespace", "new", "noexcept", "nullptr", "operator", "override",
        "private", "protected", "public", "return", "short", "signed", "sizeof", "static",
        "struct", "switch", "template", "this", "throw", "true", "try", "typedef", "typename",
        "union", "unsigned", "using", "virtual", "void", "volatile", "while",
    ]
    private static let javaKotlinKeywords: Set<String> = [
        "abstract", "as", "boolean", "break", "by", "byte", "case", "catch", "char", "class",
        "companion", "const", "continue", "data", "default", "do", "double", "else", "enum",
        "extends", "false", "final", "finally", "float", "for", "fun", "if", "implements",
        "import", "in", "init", "int", "interface", "internal", "is", "lateinit", "long", "new",
        "null", "object", "open", "override", "package", "private", "protected", "public",
        "return", "sealed", "short", "static", "super", "suspend", "switch", "this", "throw",
        "throws", "true", "try", "val", "var", "void", "when", "while",
    ]
    private static let cssKeywords: Set<String> = [
        "auto", "block", "center", "flex", "grid", "important", "inherit", "inline", "none",
        "normal", "relative", "absolute", "fixed", "sticky", "solid", "transparent", "hidden",
    ]

    public static func isDiffLanguage(_ language: String) -> Bool {
        let norm = normalizeLanguage(language)
        return norm == "diff"
    }

    /// Tokenizes a whole code document once and splits the token stream into per-line arrays,
    /// preserving multi-line constructs (`/* ... */` block comments, `<!-- ... -->` HTML comments,
    /// and multi-line JS/TS template strings) across line boundaries without per-line cache thrashing.
    public static func tokenizeLines(code: String, language: String) -> [[CodeToken]] {
        let normalized = code
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        guard !normalized.isEmpty else { return [[]] }

        let flatTokens = tokenize(code: normalized, language: language)
        var lines: [[CodeToken]] = [[]]

        for token in flatTokens {
            if !token.text.contains("\n") {
                if !token.text.isEmpty {
                    lines[lines.count - 1].append(token)
                }
                continue
            }
            let parts = token.text.split(separator: "\n", omittingEmptySubsequences: false)
            for (idx, part) in parts.enumerated() {
                if idx > 0 {
                    lines.append([])
                }
                if !part.isEmpty {
                    lines[lines.count - 1].append(CodeToken(kind: token.kind, text: String(part)))
                }
            }
        }
        return lines
    }

    public static func tokenize(code: String, language: String) -> [CodeToken] {
        let lang = normalizeLanguage(language)
        switch lang {
        case "json":
            return tokenizeJSON(code)
        case "diff":
            return tokenizeDiff(code)
        case "yaml":
            return tokenizeYAML(code)
        case "toml":
            return tokenizeTOML(code)
        case "html":
            return tokenizeMarkup(code)
        case "css":
            return tokenizeCSS(code)
        case "markdown":
            return tokenizeMarkdown(code)
        default:
            break
        }

        let keywords = keywordsFor(lang)
        let usesHashComments = (lang == "python" || lang == "bash")
        let usesDashComments = (lang == "sql")
        let usesSlashComments = !usesHashComments && !usesDashComments
        let caseInsensitiveKeywords = (lang == "sql")

        var tokens: [CodeToken] = []
        let chars = Array(code)
        let count = chars.count
        var i = 0
        var plainBuf = ""

        func flushPlain() {
            if !plainBuf.isEmpty {
                tokens.append(CodeToken(kind: .plain, text: plainBuf))
                plainBuf = ""
            }
        }

        while i < count {
            let c = chars[i]

            // C/C++ preprocessor directives (#include, #define, etc.)
            if lang == "cpp" && c == "#" && (i == 0 || chars[i - 1] == "\n") {
                flushPlain()
                let start = i
                i += 1
                while i < count && isIdentChar(chars[i]) { i += 1 }
                tokens.append(CodeToken(kind: .keyword, text: String(chars[start..<i])))
                continue
            }

            // Line comments
            if (usesSlashComments && c == "/" && i + 1 < count && chars[i + 1] == "/")
                || (usesHashComments && c == "#")
                || (usesDashComments && c == "-" && i + 1 < count && chars[i + 1] == "-") {
                flushPlain()
                let start = i
                while i < count && chars[i] != "\n" { i += 1 }
                tokens.append(CodeToken(kind: .comment, text: String(chars[start..<i])))
                continue
            }

            // Block comments /* ... */
            if usesSlashComments && c == "/" && i + 1 < count && chars[i + 1] == "*" {
                flushPlain()
                let start = i
                i += 2
                while i + 1 < count && !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
                i = min(count, i + 2)
                tokens.append(CodeToken(kind: .comment, text: String(chars[start..<i])))
                continue
            }

            // Strings ("...", '...', `...`)
            if c == "\"" || c == "'" || (lang == "ts" && c == "`") {
                flushPlain()
                let quote = c
                let start = i
                i += 1
                while i < count {
                    if chars[i] == "\\" && i + 1 < count {
                        i += 2
                        continue
                    }
                    if chars[i] == quote {
                        i += 1
                        break
                    }
                    if chars[i] == "\n" && quote != "`" {
                        break
                    }
                    i += 1
                }
                tokens.append(CodeToken(kind: .string, text: String(chars[start..<i])))
                continue
            }

            // Numbers (strictly gate hex digits behind `0x`/`0X` prefix so `10em` / `12ab` aren't mis-tokenized!)
            if c.isNumber && (i == 0 || !isIdentChar(chars[i - 1])) {
                flushPlain()
                let start = i
                i = scanNumberLiteral(chars: chars, start: i)
                tokens.append(CodeToken(kind: .number, text: String(chars[start..<i])))
                continue
            }

            // Identifiers, Keywords & Type Names
            if isIdentStart(c) || ((lang == "swift" || lang == "java") && c == "@") {
                let start = i
                if c == "@" { i += 1 }
                while i < count && isIdentChar(chars[i]) { i += 1 }
                let word = String(chars[start..<i])
                if word.hasPrefix("@") && word.count > 1 {
                    flushPlain()
                    tokens.append(CodeToken(kind: .keyword, text: word))
                } else if keywords.contains(caseInsensitiveKeywords ? word.uppercased() : word) {
                    flushPlain()
                    tokens.append(CodeToken(kind: .keyword, text: word))
                } else if let first = word.first, first.isUppercase, word.count > 1,
                          word.contains(where: { $0.isLowercase }) {
                    flushPlain()
                    tokens.append(CodeToken(kind: .typeName, text: word))
                } else {
                    plainBuf.append(word)
                }
                continue
            }

            plainBuf.append(c)
            i += 1
        }

        flushPlain()
        return tokens
    }

    // MARK: - Strict Number Scanner

    private static func scanNumberLiteral(chars: [Character], start: Int) -> Int {
        let count = chars.count
        var i = start

        // Hex literal: 0x... / 0X...
        if chars[i] == "0", i + 1 < count, (chars[i + 1] == "x" || chars[i + 1] == "X") {
            if i + 2 < count && chars[i + 2].isHexDigit {
                i += 2
                while i < count && (chars[i].isHexDigit || chars[i] == "_") {
                    i += 1
                }
                return i
            }
        }

        // Binary literal: 0b... / 0B...
        if chars[i] == "0", i + 1 < count, (chars[i + 1] == "b" || chars[i + 1] == "B") {
            if i + 2 < count && (chars[i + 2] == "0" || chars[i + 2] == "1") {
                i += 2
                while i < count && (chars[i] == "0" || chars[i] == "1" || chars[i] == "_") {
                    i += 1
                }
                return i
            }
        }

        // Decimal / floating point with optional scientific notation (`1e5`, `1.2e-3`)
        while i < count && (chars[i].isNumber || chars[i] == "_") {
            i += 1
        }
        if i + 1 < count && chars[i] == "." && chars[i + 1].isNumber {
            i += 1
            while i < count && (chars[i].isNumber || chars[i] == "_") {
                i += 1
            }
        }
        if i < count && (chars[i] == "e" || chars[i] == "E") {
            var expIdx = i + 1
            if expIdx < count && (chars[expIdx] == "+" || chars[expIdx] == "-") {
                expIdx += 1
            }
            if expIdx < count && chars[expIdx].isNumber {
                i = expIdx
                while i < count && (chars[i].isNumber || chars[i] == "_") {
                    i += 1
                }
            }
        }
        return i
    }

    // MARK: - Specialized Tokenizers (Diff, JSON, YAML, TOML, HTML/XML, CSS, Markdown)

    private static func tokenizeDiff(_ code: String) -> [CodeToken] {
        let lines = code.components(separatedBy: "\n")
        var tokens: [CodeToken] = []
        for (idx, line) in lines.enumerated() {
            let suffix = idx < lines.count - 1 ? "\n" : ""
            let text = line + suffix
            if line.hasPrefix("@@") {
                tokens.append(CodeToken(kind: .diffHunk, text: text))
            } else if line.hasPrefix("+++") || line.hasPrefix("---") || line.hasPrefix("diff ") || line.hasPrefix("index ") {
                tokens.append(CodeToken(kind: .comment, text: text))
            } else if line.hasPrefix("+") {
                tokens.append(CodeToken(kind: .diffAdded, text: text))
            } else if line.hasPrefix("-") {
                tokens.append(CodeToken(kind: .diffRemoved, text: text))
            } else {
                tokens.append(CodeToken(kind: .plain, text: text))
            }
        }
        return tokens
    }

    private static func tokenizeJSON(_ code: String) -> [CodeToken] {
        var tokens: [CodeToken] = []
        let chars = Array(code)
        let count = chars.count
        var i = 0
        var plainBuf = ""

        func flushPlain() {
            if !plainBuf.isEmpty {
                tokens.append(CodeToken(kind: .plain, text: plainBuf))
                plainBuf = ""
            }
        }

        while i < count {
            let c = chars[i]
            if c == "\"" {
                flushPlain()
                let start = i
                i += 1
                while i < count {
                    if chars[i] == "\\" && i + 1 < count { i += 2; continue }
                    if chars[i] == "\"" { i += 1; break }
                    i += 1
                }
                let str = String(chars[start..<i])
                var j = i
                while j < count && (chars[j] == " " || chars[j] == "\t") { j += 1 }
                let isKey = j < count && chars[j] == ":"
                tokens.append(CodeToken(kind: isKey ? .property : .string, text: str))
                continue
            }
            if c.isNumber || (c == "-" && i + 1 < count && chars[i + 1].isNumber) {
                flushPlain()
                let start = i
                if c == "-" { i += 1 }
                i = scanNumberLiteral(chars: chars, start: i)
                tokens.append(CodeToken(kind: .number, text: String(chars[start..<i])))
                continue
            }
            if isIdentStart(c) {
                let start = i
                while i < count && isIdentChar(chars[i]) { i += 1 }
                let word = String(chars[start..<i])
                if word == "true" || word == "false" || word == "null" {
                    flushPlain()
                    tokens.append(CodeToken(kind: .keyword, text: word))
                } else {
                    plainBuf.append(word)
                }
                continue
            }
            plainBuf.append(c)
            i += 1
        }
        flushPlain()
        return tokens
    }

    private static func tokenizeYAML(_ code: String) -> [CodeToken] {
        var tokens: [CodeToken] = []
        let lines = code.components(separatedBy: "\n")
        for (idx, line) in lines.enumerated() {
            let newline = idx < lines.count - 1 ? "\n" : ""
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("#") {
                tokens.append(CodeToken(kind: .comment, text: line + newline))
                continue
            }
            if trimmed == "---" || trimmed == "..." {
                tokens.append(CodeToken(kind: .keyword, text: line + newline))
                continue
            }
            if let colonIdx = line.firstIndex(of: ":") {
                let keyPart = String(line[..<colonIdx])
                let afterColon = String(line[line.index(after: colonIdx)...])
                if !keyPart.contains("\"") && !keyPart.contains("'") && (afterColon.isEmpty || afterColon.hasPrefix(" ")) {
                    tokens.append(CodeToken(kind: .property, text: keyPart))
                    tokens.append(CodeToken(kind: .plain, text: ":"))
                    tokenizeYamlValue(afterColon + newline, into: &tokens)
                    continue
                }
            }
            tokenizeYamlValue(line + newline, into: &tokens)
        }
        return tokens
    }

    private static func tokenizeYamlValue(_ text: String, into tokens: inout [CodeToken]) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "true" || trimmed == "false" || trimmed == "null" || trimmed == "~" {
            tokens.append(CodeToken(kind: .keyword, text: text))
        } else if (trimmed.hasPrefix("\"") && trimmed.hasSuffix("\"")) || (trimmed.hasPrefix("'") && trimmed.hasSuffix("'")) {
            tokens.append(CodeToken(kind: .string, text: text))
        } else if !trimmed.isEmpty && trimmed.allSatisfy({ $0.isNumber || $0 == "." || $0 == "-" }) && trimmed.contains(where: \.isNumber) {
            tokens.append(CodeToken(kind: .number, text: text))
        } else {
            tokens.append(CodeToken(kind: .plain, text: text))
        }
    }

    private static func tokenizeTOML(_ code: String) -> [CodeToken] {
        var tokens: [CodeToken] = []
        let lines = code.components(separatedBy: "\n")
        for (idx, line) in lines.enumerated() {
            let newline = idx < lines.count - 1 ? "\n" : ""
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("#") {
                tokens.append(CodeToken(kind: .comment, text: line + newline))
            } else if trimmed.hasPrefix("[") && trimmed.hasSuffix("]") {
                tokens.append(CodeToken(kind: .typeName, text: line + newline))
            } else if let eqIdx = line.firstIndex(of: "=") {
                let keyPart = String(line[..<eqIdx])
                let valPart = String(line[line.index(after: eqIdx)...])
                tokens.append(CodeToken(kind: .property, text: keyPart))
                tokens.append(CodeToken(kind: .plain, text: "="))
                tokenizeYamlValue(valPart + newline, into: &tokens)
            } else {
                tokens.append(CodeToken(kind: .plain, text: line + newline))
            }
        }
        return tokens
    }

    private static func tokenizeMarkup(_ code: String) -> [CodeToken] {
        var tokens: [CodeToken] = []
        let chars = Array(code)
        let count = chars.count
        var i = 0
        var plainBuf = ""

        func flushPlain() {
            if !plainBuf.isEmpty {
                tokens.append(CodeToken(kind: .plain, text: plainBuf))
                plainBuf = ""
            }
        }

        while i < count {
            if chars[i] == "<" {
                // HTML comment <!-- ... -->
                if i + 3 < count && chars[i + 1] == "!" && chars[i + 2] == "-" && chars[i + 3] == "-" {
                    flushPlain()
                    let start = i
                    i += 4
                    while i + 2 < count && !(chars[i] == "-" && chars[i + 1] == "-" && chars[i + 2] == ">") {
                        i += 1
                    }
                    i = min(count, i + 3)
                    tokens.append(CodeToken(kind: .comment, text: String(chars[start..<i])))
                    continue
                }
                // Tag <tag attr="val">
                flushPlain()
                let tagOpenStart = i
                i += 1
                if i < count && (chars[i] == "/" || chars[i] == "!") { i += 1 }
                while i < count && (chars[i].isLetter || chars[i].isNumber || chars[i] == "-" || chars[i] == ":") {
                    i += 1
                }
                tokens.append(CodeToken(kind: .keyword, text: String(chars[tagOpenStart..<i])))
                while i < count && chars[i] != ">" {
                    let ch = chars[i]
                    if ch == "\"" || ch == "'" {
                        let q = ch
                        let sStart = i
                        i += 1
                        while i < count && chars[i] != q { i += 1 }
                        if i < count { i += 1 }
                        tokens.append(CodeToken(kind: .string, text: String(chars[sStart..<i])))
                    } else if isIdentStart(ch) {
                        let aStart = i
                        while i < count && (isIdentChar(chars[i]) || chars[i] == "-" || chars[i] == ":") { i += 1 }
                        tokens.append(CodeToken(kind: .property, text: String(chars[aStart..<i])))
                    } else {
                        tokens.append(CodeToken(kind: .plain, text: String(ch)))
                        i += 1
                    }
                }
                if i < count && chars[i] == ">" {
                    tokens.append(CodeToken(kind: .keyword, text: ">"))
                    i += 1
                }
                continue
            }
            plainBuf.append(chars[i])
            i += 1
        }
        flushPlain()
        return tokens
    }

    private static func tokenizeCSS(_ code: String) -> [CodeToken] {
        var tokens: [CodeToken] = []
        let chars = Array(code)
        let count = chars.count
        var i = 0
        var plainBuf = ""

        func flushPlain() {
            if !plainBuf.isEmpty {
                tokens.append(CodeToken(kind: .plain, text: plainBuf))
                plainBuf = ""
            }
        }

        while i < count {
            let c = chars[i]
            if c == "/" && i + 1 < count && chars[i + 1] == "*" {
                flushPlain()
                let start = i
                i += 2
                while i + 1 < count && !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
                i = min(count, i + 2)
                tokens.append(CodeToken(kind: .comment, text: String(chars[start..<i])))
                continue
            }
            if c == "\"" || c == "'" {
                flushPlain()
                let q = c
                let start = i
                i += 1
                while i < count && chars[i] != q && chars[i] != "\n" {
                    if chars[i] == "\\" && i + 1 < count { i += 2; continue }
                    i += 1
                }
                if i < count && chars[i] == q { i += 1 }
                tokens.append(CodeToken(kind: .string, text: String(chars[start..<i])))
                continue
            }
            if c == "@" {
                flushPlain()
                let start = i
                i += 1
                while i < count && (isIdentChar(chars[i]) || chars[i] == "-") { i += 1 }
                tokens.append(CodeToken(kind: .keyword, text: String(chars[start..<i])))
                continue
            }
            if c == "#" && i + 1 < count && chars[i + 1].isHexDigit {
                flushPlain()
                let start = i
                i += 1
                while i < count && chars[i].isHexDigit { i += 1 }
                tokens.append(CodeToken(kind: .number, text: String(chars[start..<i])))
                continue
            }
            if c.isNumber && (i == 0 || !isIdentChar(chars[i - 1])) {
                flushPlain()
                let start = i
                i = scanNumberLiteral(chars: chars, start: i)
                tokens.append(CodeToken(kind: .number, text: String(chars[start..<i])))
                continue
            }
            if isIdentStart(c) || c == "-" {
                let start = i
                while i < count && (isIdentChar(chars[i]) || chars[i] == "-") { i += 1 }
                let word = String(chars[start..<i])
                var j = i
                while j < count && (chars[j] == " " || chars[j] == "\t") { j += 1 }
                if j < count && chars[j] == ":" {
                    flushPlain()
                    tokens.append(CodeToken(kind: .property, text: word))
                } else if cssKeywords.contains(word) {
                    flushPlain()
                    tokens.append(CodeToken(kind: .keyword, text: word))
                } else {
                    plainBuf.append(word)
                }
                continue
            }
            plainBuf.append(c)
            i += 1
        }
        flushPlain()
        return tokens
    }

    private static func tokenizeMarkdown(_ code: String) -> [CodeToken] {
        var tokens: [CodeToken] = []
        let lines = code.components(separatedBy: "\n")
        for (idx, line) in lines.enumerated() {
            let newline = idx < lines.count - 1 ? "\n" : ""
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("#") {
                tokens.append(CodeToken(kind: .keyword, text: line + newline))
            } else if trimmed.hasPrefix(">") {
                tokens.append(CodeToken(kind: .comment, text: line + newline))
            } else if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                tokens.append(CodeToken(kind: .typeName, text: line + newline))
            } else {
                tokens.append(CodeToken(kind: .plain, text: line + newline))
            }
        }
        return tokens
    }

    private static func normalizeLanguage(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "swift": return "swift"
        case "ts", "tsx", "typescript", "js", "jsx", "javascript": return "ts"
        case "py", "python": return "python"
        case "rs", "rust": return "rust"
        case "go", "golang": return "go"
        case "sh", "bash", "zsh", "shell": return "bash"
        case "json", "jsonc": return "json"
        case "sql", "sqlite": return "sql"
        case "diff", "patch": return "diff"
        case "yaml", "yml": return "yaml"
        case "toml": return "toml"
        case "html", "htm", "xml", "svg": return "html"
        case "css", "scss", "less": return "css"
        case "c", "h", "cpp", "c++", "cc", "cxx", "hpp", "objc", "objective-c": return "cpp"
        case "java", "kt", "kts", "kotlin": return "java"
        case "md", "markdown": return "markdown"
        default: return "plain"
        }
    }

    private static func keywordsFor(_ lang: String) -> Set<String> {
        switch lang {
        case "swift": return swiftKeywords
        case "ts": return tsKeywords
        case "python": return pythonKeywords
        case "rust": return rustKeywords
        case "go": return goKeywords
        case "bash": return bashKeywords
        case "sql": return sqlKeywords
        case "cpp": return cppKeywords
        case "java": return javaKotlinKeywords
        default: return []
        }
    }

    private static func isIdentStart(_ c: Character) -> Bool {
        c.isLetter || c == "_"
    }

    private static func isIdentChar(_ c: Character) -> Bool {
        c.isLetter || c.isNumber || c == "_"
    }
}
