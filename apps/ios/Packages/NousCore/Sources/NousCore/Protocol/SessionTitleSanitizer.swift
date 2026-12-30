import Foundation

// MARK: - Session Title Sanitizer (1:1 Parity with apps/web/src/lib/rollover-chains.ts)

/// Cleans machine wrapper shells (`<forwarded_message ...>`, `<card title="...">`, `<image ...>`,
/// `[TIER:*]`, `[turn:*]`, `[SCHEDULED_WAKEUP ...]`, `[EXTERNAL_DELEGATION_UPDATE]`, `【来自...】`,
/// execution notes, HTML comments, Markdown syntax, and bare `sess_xxxx` IDs) into crisp
/// human-readable single-line session titles while preserving `snake_case_id` identifiers.
public enum SessionTitleSanitizer {
    private static let bridgeXmlTagPattern =
        #"</?(?:forwarded_message|card|image|img|file|attachment|mention|at|quote|reply|message|msg|system_instructions|context|metadata|rich_text|post|audio|video|sticker|share_chat|share_user|interactive)\b[^>]*>"#

    public static func formatFallbackTitle(sessionId: String?) -> String {
        let raw = (sessionId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return "未命名会话" }
        let stripped = raw.replacingOccurrences(of: #"^sess_"#, with: "", options: [.regularExpression, .caseInsensitive])
        let shortId = String(stripped.prefix(8))
        return shortId.isEmpty ? "未命名会话" : "未命名会话 · \(shortId)"
    }

    /// Strips Markdown formatting into a clean single-line summary while protecting
    /// code identifiers containing underscores (e.g. `snake_case_id`, `nous_bot_delegate`).
    public static func stripMarkdownSummary(_ md: String, maxChars: Int? = nil) -> String {
        guard !md.isEmpty else { return "" }
        var s = md
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")

        s = s.replacingOccurrences(of: #"<!--[\s\S]*?-->"#, with: " ", options: .regularExpression)
        s = s.replacingOccurrences(of: #"</?card\b[^>]*>"#, with: " ", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: #"```[a-zA-Z0-9_+-]*[ \t]*\n?"#, with: " ", options: .regularExpression)
        s = s.replacingOccurrences(of: #"!\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: #"`([^`]+)`"#, with: "$1", options: .regularExpression)

        let processedLines: [String] = s.components(separatedBy: "\n").compactMap { rawLine in
            var l = rawLine.trimmingCharacters(in: .whitespaces)
            if l.isEmpty { return nil }
            if l.range(of: #"^[-*_]{3,}$"#, options: .regularExpression) != nil { return nil }
            var prev = ""
            while prev != l {
                prev = l
                l = l.replacingOccurrences(
                    of: #"^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)"#,
                    with: "",
                    options: .regularExpression
                )
            }
            if l.range(of: #"^\|[\s:-]+\|$"#, options: .regularExpression) != nil { return nil }
            if l.hasPrefix("|") && l.hasSuffix("|") && l.count >= 2 {
                let inner = String(l.dropFirst().dropLast())
                l = inner
                    .components(separatedBy: "|")
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                    .filter { !$0.isEmpty }
                    .joined(separator: " · ")
            }
            l = l.trimmingCharacters(in: .whitespaces)
            return l.isEmpty ? nil : l
        }

        s = processedLines.joined(separator: " ")

        // Word-boundary underscore protection preserves `snake_case_id`
        s = s.replacingOccurrences(of: #"\*\*([^*]+)\*\*"#, with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: #"(?<!\w)__([^_]+)__(?!\w)"#, with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: #"(?<!\*)\*([^*\n]+)\*(?!\*)"#, with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: #"(?<!\w)_([^_\n]+)_(?!\w)"#, with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: #"~~([^~]+)~~"#, with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: #"[`~]+"#, with: "", options: .regularExpression)
        s = s.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        return clamp(s, maxChars: maxChars)
    }

    public static func sanitize(
        _ raw: String,
        maxChars: Int? = nil,
        fallbackSessionId: String? = nil
    ) -> String {
        func resolveFallback() -> String {
            fallbackSessionId != nil ? formatFallbackTitle(sessionId: fallbackSessionId) : ""
        }

        guard !raw.isEmpty else { return resolveFallback() }

        // Handle structured system turn envelopes directly so titles stay human-friendly
        if let envelope = SystemTurnEnvelopeParser.parse(raw) {
            let structuredTitle: String? = switch envelope {
            case .scheduledWakeup(let e):
                e.title
            case .lifecycleReport(let e):
                e.action.lowercased() == "restart" ? "系统自重启" : "系统运维 · \(e.action)"
            case .decisionAnswered(let e):
                e.title
            case .browserTakeover(let e):
                e.outcome == .completed ? "浏览器接管完成" : "浏览器接管已取消"
            case .externalDelegation(let e):
                e.title
                    ?? e.summary.flatMap { s -> String? in
                        let clean = stripMarkdownSummary(s)
                        return clean.isEmpty ? nil : clean
                    }
                    ?? e.targetBot.map { "跨 Hub 委派 · \($0)" }
                    ?? {
                        let remainder = e.rawText
                            .replacingOccurrences(
                                of: #"^\s*\[EXTERNAL_DELEGATION_UPDATE[^\]]*\]?\s*"#,
                                with: "",
                                options: [.regularExpression, .caseInsensitive]
                            )
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                        let clean = stripMarkdownSummary(remainder)
                        return clean.isEmpty ? "跨 Hub 外部委派" : clean
                    }()
            case .batchOverride(let e):
                "委派批次进度 (\(e.completedCount)/\(e.expectedCount))"
            case .genericSystem(let e):
                e.attributes["title"] ?? (e.body.isEmpty ? e.tag : stripMarkdownSummary(e.body))
            }
            if let title = structuredTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                return clamp(stripMarkdownSummary(title), maxChars: maxChars)
            }
        }

        let fallbackCardTitle = extractCardTitle(raw)

        var s = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        s = s.replacingOccurrences(of: #"<!--[\s\S]*?-->"#, with: " ", options: .regularExpression)
        s = s.replacingOccurrences(of: #"<system_instructions\b[^>]*>[\s\S]*?</system_instructions>"#, with: " ", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: bridgeXmlTagPattern, with: " ", options: [.regularExpression, .caseInsensitive])
        // Unclosed truncated XML opening tag at end of snippet
        s = s.replacingOccurrences(
            of: #"<(?:forwarded_message|card|image|file|attachment|mention|system_instructions)\b[^>\n]*$"#,
            with: " ",
            options: [.regularExpression, .caseInsensitive]
        )
        s = s.replacingOccurrences(of: #"[（(]\s*(?:执行说明|系统说明|桥接说明|回复规范)\s*[:：][\s\S]*?[）)]"#, with: " ", options: .regularExpression)
        s = s.replacingOccurrences(of: #"[（(]\s*(?:执行说明|系统说明|桥接说明|回复规范)\s*[:：][\s\S]*$"#, with: " ", options: .regularExpression)
        s = s.replacingOccurrences(of: #"\(\s*Execution\s+(?:note|instructions?)\s*[:：][\s\S]*?\)"#, with: " ", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: #"(?:^|\n)\s*执行说明\s*[:：][\s\S]*$"#, with: "", options: .regularExpression)

        var prev = ""
        while prev != s {
            prev = s
            s = s.replacingOccurrences(of: #"^\s*\[TIER:[^\]]*\]?\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
            s = s.replacingOccurrences(of: #"^\s*\[turn:[^\]]*\]?\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
            s = s.replacingOccurrences(of: #"^\s*\[CHILD_REPORT[^\]]*\]?\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
            s = s.replacingOccurrences(of: #"^\s*\[SCHEDULED_WAKEUP[^\]]*\]?\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
            s = s.replacingOccurrences(of: #"^\s*\[EXTERNAL_DELEGATION_UPDATE[^\]]*\]?\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
            s = s.replacingOccurrences(of: #"^\s*\[(?:LIFECYCLE_REPORT|DECISION_ANSWERED|BROWSER_TAKEOVER|BATCH_OVERRIDE|SYSTEM_EVENT|SYSTEM)[^\]]*\]?\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
            s = s.replacingOccurrences(of: #"^\s*【来自[^】]*】\s*[:：]?\s*"#, with: "", options: .regularExpression)
            s = s.replacingOccurrences(of: #"^\s*\[From\s+[^\]]+\]\s*[:：]?\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
            s = s.replacingOccurrences(of: #"^\s*sess_[a-zA-Z0-9_-]{4,}\s*[:：\-·]\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
        }
        s = s.replacingOccurrences(of: #"\[(?:TIER|turn):[^\]]*\]"#, with: " ", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: #"\[(?:TIER|turn):[^\s\]]*"#, with: " ", options: [.regularExpression, .caseInsensitive])

        let firstLine = s
            .components(separatedBy: "\n")
            .map { line -> String in
                var l = line.trimmingCharacters(in: .whitespaces)
                var lp = ""
                while lp != l {
                    lp = l
                    l = l.replacingOccurrences(of: #"^\s*【来自[^】]*】\s*[:：]?\s*"#, with: "", options: .regularExpression)
                    l = l.replacingOccurrences(of: #"^(?:消息内容|用户消息|正文)[:：]\s*"#, with: "", options: .regularExpression)
                }
                return stripMarkdownSummary(l)
            }
            .first(where: { !$0.isEmpty && !isBareSessionId($0) })

        var compact = firstLine ?? ""
        if compact.isEmpty, let cardTitle = fallbackCardTitle {
            compact = stripMarkdownSummary(cardTitle)
        }
        if compact.isEmpty || isBareSessionId(compact) {
            return resolveFallback()
        }

        return clamp(compact, maxChars: maxChars)
    }

    // MARK: - Helpers

    private static func isBareSessionId(_ text: String) -> Bool {
        text.range(of: #"^sess_[a-zA-Z0-9_-]{4,}$"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func extractCardTitle(_ raw: String) -> String? {
        guard let regex = try? NSRegularExpression(
            pattern: #"<card\b[^>]*\btitle\s*=\s*(?:"([^"]+)"|'([^']+)')"#,
            options: [.caseInsensitive]
        ),
              let match = regex.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)) else {
            return nil
        }
        for groupIdx in 1...2 where groupIdx < match.numberOfRanges {
            let r = match.range(at: groupIdx)
            if r.location != NSNotFound, let swiftRange = Range(r, in: raw) {
                let val = String(raw[swiftRange]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !val.isEmpty { return val }
            }
        }
        return nil
    }

    private static func clamp(_ text: String, maxChars: Int?) -> String {
        guard let maxChars, maxChars > 0, text.count > maxChars else { return text }
        let prefixLen = max(1, maxChars - 1)
        let clipped = String(text.prefix(prefixLen)).trimmingCharacters(in: .whitespaces)
        return "\(clipped)…"
    }
}
