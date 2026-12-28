import Foundation

// MARK: - Assistant Directives: [OPTIONS: ...] & <!-- OUTBOUND_DRAFT {...} -->

public struct OutboundDraftCardData: Sendable, Equatable, Identifiable {
    public let id: String
    public let recipient: String?
    public let channel: String?
    public let subject: String?
    public let body: String?
    public let status: String?
    public let rawJson: String

    public init(
        id: String? = nil,
        recipient: String? = nil,
        channel: String? = nil,
        subject: String? = nil,
        body: String? = nil,
        status: String? = nil,
        rawJson: String
    ) {
        self.recipient = recipient
        self.channel = channel
        self.subject = subject
        self.body = body
        self.status = status
        self.rawJson = rawJson
        self.id = id ?? "\(channel ?? "draft"):\(recipient ?? ""):\(subject ?? String((body ?? rawJson).prefix(24)))"
    }
}

public struct ParsedAssistantDirectives: Sendable, Equatable {
    public let cleanedMarkdown: String
    public let quickReplyOptions: [String]
    public let outboundDrafts: [OutboundDraftCardData]

    public init(
        cleanedMarkdown: String,
        quickReplyOptions: [String],
        outboundDrafts: [OutboundDraftCardData]
    ) {
        self.cleanedMarkdown = cleanedMarkdown
        self.quickReplyOptions = quickReplyOptions
        self.outboundDrafts = outboundDrafts
    }
}

/// Parses assistant-emitted structured UI directives (`[OPTIONS: A | B | C]` quick replies and
/// `<!-- OUTBOUND_DRAFT {...} -->` draft cards) with strict code-fence/inline-code protection.
public enum AssistantDirectiveParser {
    private static let maxQuickReplyOptionLength = 80
    private static let maxQuickReplyOptions = 12

    public static func parse(_ markdown: String) -> ParsedAssistantDirectives {
        let optionsResult = extractQuickReplyOptions(markdown)
        let draftsResult = extractOutboundDrafts(optionsResult.cleanedMarkdown)
        return ParsedAssistantDirectives(
            cleanedMarkdown: draftsResult.cleanMarkdown,
            quickReplyOptions: optionsResult.options,
            outboundDrafts: draftsResult.drafts
        )
    }

    /// Extracts `[OPTIONS: A | B | C]` strictly from the last non-empty standalone line of assistant
    /// Markdown, ignoring fenced code blocks (` ``` ` and `~~~`, including unclosed fences) and options > 80 chars.
    public static func extractQuickReplyOptions(_ markdown: String) -> (cleanedMarkdown: String, options: [String]) {
        guard !markdown.isEmpty,
              markdown.range(of: #"\[OPTIONS\s*[:：]"#, options: [.regularExpression, .caseInsensitive]) != nil else {
            return (markdown, [])
        }

        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let rawLines = normalized.components(separatedBy: "\n")

        var lastNonEmptyIdx = -1
        for idx in stride(from: rawLines.count - 1, through: 0, by: -1) {
            if !rawLines[idx].trimmingCharacters(in: .whitespaces).isEmpty {
                lastNonEmptyIdx = idx
                break
            }
        }
        guard lastNonEmptyIdx >= 0 else {
            return (markdown, [])
        }

        // Track CommonMark fenced code blocks up to lastNonEmptyIdx
        var openFenceChar: Character?
        var openFenceLen = 0
        for i in 0...lastNonEmptyIdx {
            let line = rawLines[i]
            if openFenceChar == nil {
                if let open = matchFenceOpen(line) {
                    if open.char == "~" || !open.info.contains("`") {
                        openFenceChar = open.char
                        openFenceLen = open.count
                        if i == lastNonEmptyIdx {
                            return (markdown, [])
                        }
                        continue
                    }
                }
            } else {
                if i == lastNonEmptyIdx {
                    return (markdown, [])
                }
                if let fChar = openFenceChar, matchFenceClose(line, char: fChar, minCount: openFenceLen) {
                    openFenceChar = nil
                    openFenceLen = 0
                }
            }
        }

        let lastLineTrimmed = rawLines[lastNonEmptyIdx].trimmingCharacters(in: .whitespaces)
        guard let regex = try? NSRegularExpression(
            pattern: #"^\[OPTIONS\s*[:：]\s*([^\]\r\n]+)\]$"#,
            options: [.caseInsensitive]
        ),
              let match = regex.firstMatch(in: lastLineTrimmed, range: NSRange(lastLineTrimmed.startIndex..., in: lastLineTrimmed)),
              match.numberOfRanges >= 2,
              let innerRange = Range(match.range(at: 1), in: lastLineTrimmed) else {
            return (markdown, [])
        }

        let inner = String(lastLineTrimmed[innerRange])
        let candidates = inner
            .components(separatedBy: CharacterSet(charactersIn: "|｜"))
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }

        guard !candidates.isEmpty,
              !candidates.contains(where: { $0.count > maxQuickReplyOptionLength }) else {
            return (markdown, [])
        }

        var collected: [String] = []
        var seen = Set<String>()
        for opt in candidates {
            if seen.insert(opt).inserted && collected.count < maxQuickReplyOptions {
                collected.append(opt)
            }
        }
        guard !collected.isEmpty else {
            return (markdown, [])
        }

        var cleaned = rawLines[..<lastNonEmptyIdx].joined(separator: "\n")
        cleaned = cleaned.replacingOccurrences(of: #"[ \t]+\n"#, with: "\n", options: .regularExpression)
        cleaned = cleaned.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
        while cleaned.last == "\n" || cleaned.last == " " || cleaned.last == "\t" {
            cleaned.removeLast()
        }
        return (cleaned, collected)
    }

    /// Extracts `<!-- OUTBOUND_DRAFT {...} -->` markers outside fenced code blocks and inline code spans.
    public static func extractOutboundDrafts(_ rawText: String) -> (cleanMarkdown: String, drafts: [OutboundDraftCardData]) {
        guard !rawText.isEmpty, rawText.contains("OUTBOUND_DRAFT") else {
            return (rawText, [])
        }

        var drafts: [OutboundDraftCardData] = []
        let segments = splitPreservingCode(rawText)
        var rebuilt: [String] = []

        for seg in segments {
            if seg.isCode {
                rebuilt.append(seg.text)
            } else {
                rebuilt.append(replaceDraftComments(in: seg.text, collected: &drafts))
            }
        }

        let cleaned = rebuilt
            .joined()
            .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        return (cleaned, drafts)
    }

    /// Parses the JSON payload inside a single `<!-- OUTBOUND_DRAFT {...} -->` HTML comment.
    public static func parseOutboundDraftJSON(_ rawInner: String) -> OutboundDraftCardData? {
        let inner = rawInner.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !inner.isEmpty, !isPlaceholderValue(inner) else { return nil }
        guard let data = inner.data(using: .utf8),
              let jsonObj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }

        func pickStr(_ keys: [String]) -> String? {
            for k in keys {
                if let s = jsonObj[k] as? String, !isPlaceholderValue(s) {
                    return s.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
            return nil
        }

        let channel = pickStr(["channel", "platform", "via"])
        let recipient = pickStr(["recipient", "target", "to", "chatName", "chat_name", "chatId", "chat_id", "receive_id"])
        let subject = pickStr(["subject", "title", "summary"])
        let body = pickStr(["body", "content", "text", "message", "markdown", "raw"])
        let status = pickStr(["status", "state"])

        guard body != nil || subject != nil else { return nil }

        return OutboundDraftCardData(
            recipient: recipient,
            channel: channel,
            subject: subject,
            body: body,
            status: status,
            rawJson: inner
        )
    }

    // MARK: - Internal Helpers

    private static func isPlaceholderValue(_ val: String?) -> Bool {
        guard let val else { return true }
        let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        let pattern = #"^(?:\.{2,}|…+|\{\s*(?:\.{2,}|…+)?\s*\}|\[\s*(?:\.{2,}|…+)?\s*\]|<\s*(?:\.{2,}|…+)?\s*>|tbd|todo|placeholder|none|null|n\/a|-+)$"#
        return trimmed.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private struct TextSegment {
        let text: String
        let isCode: Bool
    }

    private static func splitPreservingCode(_ raw: String) -> [TextSegment] {
        guard let regex = try? NSRegularExpression(pattern: #"(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)"#) else {
            return [TextSegment(text: raw, isCode: false)]
        }
        let ns = raw as NSString
        let matches = regex.matches(in: raw, range: NSRange(location: 0, length: ns.length))
        if matches.isEmpty {
            return [TextSegment(text: raw, isCode: false)]
        }

        var segments: [TextSegment] = []
        var cursor = 0
        for m in matches {
            if m.range.location > cursor {
                let plain = ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
                segments.append(TextSegment(text: plain, isCode: false))
            }
            let code = ns.substring(with: m.range)
            segments.append(TextSegment(text: code, isCode: true))
            cursor = m.range.location + m.range.length
        }
        if cursor < ns.length {
            segments.append(TextSegment(text: ns.substring(from: cursor), isCode: false))
        }
        return segments
    }

    private static func replaceDraftComments(in segment: String, collected: inout [OutboundDraftCardData]) -> String {
        guard segment.contains("OUTBOUND_DRAFT"),
              let regex = try? NSRegularExpression(pattern: #"<!--\s*OUTBOUND_DRAFT\b([\s\S]*?)-->"#) else {
            return segment
        }
        let ns = segment as NSString
        let matches = regex.matches(in: segment, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return segment }

        var output = ""
        var cursor = 0
        for m in matches {
            if m.range.location > cursor {
                output += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
            }
            let inner = m.numberOfRanges >= 2 ? ns.substring(with: m.range(at: 1)) : ""
            if let draft = parseOutboundDraftJSON(inner) {
                collected.append(draft)
            } else {
                output += ns.substring(with: m.range)
            }
            cursor = m.range.location + m.range.length
        }
        if cursor < ns.length {
            output += ns.substring(from: cursor)
        }
        return output
    }

    private static func matchFenceOpen(_ line: String) -> (char: Character, count: Int, info: String)? {
        var idx = line.startIndex
        var spaces = 0
        while idx < line.endIndex && spaces < 3 && (line[idx] == " " || line[idx] == "\t") {
            idx = line.index(after: idx)
            spaces += 1
        }
        guard idx < line.endIndex else { return nil }
        let first = line[idx]
        guard first == "`" || first == "~" else { return nil }
        var count = 0
        var scan = idx
        while scan < line.endIndex && line[scan] == first {
            count += 1
            scan = line.index(after: scan)
        }
        guard count >= 3 else { return nil }
        return (first, count, String(line[scan...]))
    }

    private static func matchFenceClose(_ line: String, char: Character, minCount: Int) -> Bool {
        var idx = line.startIndex
        var spaces = 0
        while idx < line.endIndex && spaces < 3 && (line[idx] == " " || line[idx] == "\t") {
            idx = line.index(after: idx)
            spaces += 1
        }
        var count = 0
        while idx < line.endIndex && line[idx] == char {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= minCount else { return false }
        while idx < line.endIndex {
            if line[idx] != " " && line[idx] != "\t" { return false }
            idx = line.index(after: idx)
        }
        return true
    }
}
