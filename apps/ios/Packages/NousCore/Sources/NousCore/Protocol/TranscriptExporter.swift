import Foundation

// MARK: - Context Window & Prompt Cache Usage Metrics

public enum ContextUsageSeverity: String, Sendable, Equatable {
    /// Context usage < 65%
    case healthy
    /// Context usage 65%–85%
    case warning
    /// Context usage > 85%
    case critical
}

public struct SessionUsageMetrics: Sendable, Equatable {
    public let currentContextTokens: Int
    public let peakContextTokens: Int
    public let contextWindowTokens: Int?
    public let totalInputTokens: Int
    public let totalCachedTokens: Int
    public let totalOutputTokens: Int

    public init(
        currentContextTokens: Int,
        peakContextTokens: Int,
        contextWindowTokens: Int?,
        totalInputTokens: Int,
        totalCachedTokens: Int,
        totalOutputTokens: Int
    ) {
        self.currentContextTokens = max(0, currentContextTokens)
        self.peakContextTokens = max(self.currentContextTokens, max(0, peakContextTokens))
        if let window = contextWindowTokens, window > 0 {
            self.contextWindowTokens = window
        } else {
            self.contextWindowTokens = nil
        }
        self.totalInputTokens = max(0, totalInputTokens)
        self.totalCachedTokens = max(0, totalCachedTokens)
        self.totalOutputTokens = max(0, totalOutputTokens)
    }

    public init(session: SessionSummary, catalogContextWindowTokens: Int? = nil) {
        let current = session.lastTurnContextTokens
            ?? session.lastTurnInputTokens
            ?? session.peakContextTokens
            ?? 0
        let peak = max(session.peakContextTokens ?? 0, current)
        let window = session.contextWindowTokens ?? catalogContextWindowTokens
        self.init(
            currentContextTokens: current,
            peakContextTokens: peak,
            contextWindowTokens: window,
            totalInputTokens: session.totalInputTokens,
            totalCachedTokens: session.totalCachedTokens,
            totalOutputTokens: session.totalOutputTokens
        )
    }

    public var hasTokenData: Bool {
        currentContextTokens > 0
            || peakContextTokens > 0
            || totalInputTokens > 0
            || totalCachedTokens > 0
            || totalOutputTokens > 0
    }

    /// Unclamped context usage ratio (`currentContextTokens / contextWindowTokens`), if window is known.
    public var rawContextUsageRatio: Double? {
        guard let window = contextWindowTokens, window > 0 else { return nil }
        return Double(currentContextTokens) / Double(window)
    }

    /// Clamped `[0, 1]` ratio suitable for rendering a progress bar.
    public var clampedContextUsageRatio: Double? {
        guard let raw = rawContextUsageRatio else { return nil }
        return min(max(raw, 0.0), 1.0)
    }

    /// Rounded percentage (`0...100+`) of the context window currently occupied.
    public var contextUsagePercent: Int? {
        guard let raw = rawContextUsageRatio else { return nil }
        return max(0, Int((raw * 100.0).rounded()))
    }

    /// Severity threshold: `<65%` healthy (Teal), `65%–85%` warning (Amber), `>85%` critical (Crimson).
    public var contextSeverity: ContextUsageSeverity {
        guard let raw = rawContextUsageRatio else { return .healthy }
        if raw > 0.85 {
            return .critical
        } else if raw >= 0.65 {
            return .warning
        } else {
            return .healthy
        }
    }

    /// Prompt cache hit ratio percentage (`0...100`) derived from `totalCachedTokens / totalInputTokens`.
    public var cacheHitPercent: Int? {
        guard totalInputTokens > 0 else { return nil }
        let ratio = min(max(Double(totalCachedTokens) / Double(totalInputTokens), 0.0), 1.0)
        return Int((ratio * 100.0).rounded())
    }

    /// Compact human-readable token count (`850`, `2.1K`, `12.4K`, `200K`, `1.2M`).
    public static func formattedTokenCount(_ count: Int) -> String {
        let clamped = max(0, count)
        if clamped < 1_000 {
            return "\(clamped)"
        }
        if clamped < 1_000_000 {
            let thousands = Double(clamped) / 1_000.0
            if clamped >= 100_000 {
                return "\(Int(thousands.rounded()))K"
            }
            let rounded = (thousands * 10.0).rounded() / 10.0
            if rounded.truncatingRemainder(dividingBy: 1.0) == 0 {
                return "\(Int(rounded))K"
            }
            return String(format: "%.1fK", rounded)
        }
        let millions = Double(clamped) / 1_000_000.0
        let rounded = (millions * 10.0).rounded() / 10.0
        if rounded.truncatingRemainder(dividingBy: 1.0) == 0 {
            return "\(Int(rounded))M"
        }
        return String(format: "%.1fM", rounded)
    }

    /// Concise formatted breakdown: e.g. `12.4K in · 9.8K cached (79%) · 2.1K out`.
    public var tokenBreakdownSummary: String {
        let inStr = Self.formattedTokenCount(totalInputTokens)
        let outStr = Self.formattedTokenCount(totalOutputTokens)
        if let hitPct = cacheHitPercent, totalCachedTokens > 0 {
            let cachedStr = Self.formattedTokenCount(totalCachedTokens)
            return "\(inStr) in · \(cachedStr) cached (\(hitPct)%) · \(outStr) out"
        }
        return "\(inStr) in · \(outStr) out"
    }

    /// Concise context window summary: e.g. `64.2K / 200K (32%)`.
    public var contextWindowSummary: String {
        let usedStr = Self.formattedTokenCount(currentContextTokens)
        if let window = contextWindowTokens, let pct = contextUsagePercent {
            let winStr = Self.formattedTokenCount(window)
            return "\(usedStr) / \(winStr) (\(pct)%)"
        }
        return usedStr
    }
}

// MARK: - In-Conversation Search Matcher

public enum ConversationSearchMatcher {
    /// Event kinds searchable in the conversation timeline.
    public static let searchableKinds: Set<String> = [
        "user_msg",
        "user_steer",
        "assistant_final",
        "error",
    ]

    /// Returns ordered matching event IDs (matching `ConversationTimelineItem.event` id `"ev-\(ev.id)"` via `event.id`)
    /// for a case-insensitive substring query across loaded user, assistant, and error events.
    public static func matchingEventIds(query: String, in events: [SessionEvent]) -> [String] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return [] }
        return events.compactMap { ev in
            guard searchableKinds.contains(ev.kind) || ev.isInterruptedUnknownJobState else {
                return nil
            }
            let matchesText = ev.textContent.map {
                !$0.isEmpty && $0.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) != nil
            } ?? false
            let matchesPartial = ev.partialText.map {
                $0.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) != nil
            } ?? false
            guard matchesText || matchesPartial else {
                return nil
            }
            return ev.id
        }
    }

    /// Returns the first top-level `MarkdownBlock.id` inside `markdown` whose text matches `query`
    /// (case/diacritic insensitive), enabling block-level scroll targeting inside long assistant replies.
    public static func firstMatchingBlockId(query: String, inMarkdown markdown: String) -> Int? {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty, !markdown.isEmpty else { return nil }
        let blocks = MarkdownBlockParser.parse(markdown)
        for block in blocks {
            if blockMatches(block, needle: needle) {
                return block.id
            }
        }
        return nil
    }

    private static func containsNeedle(_ text: String?, needle: String) -> Bool {
        guard let text, !text.isEmpty else { return false }
        return text.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) != nil
    }

    private static func blockMatches(_ block: MarkdownBlock, needle: String) -> Bool {
        switch block.kind {
        case .heading(_, let text), .paragraph(let text), .blockquote(let text):
            return containsNeedle(text, needle: needle)
        case .blockquoteBlocks(let children), .callout(_, let children):
            return children.contains { blockMatches($0, needle: needle) }
        case .details(let summary, let children):
            return containsNeedle(summary, needle: needle)
                || children.contains { blockMatches($0, needle: needle) }
        case .list(let items):
            return items.contains { item in
                containsNeedle(item.text, needle: needle)
                    || item.nestedBlocks.contains { blockMatches($0, needle: needle) }
            }
        case .table(let headers, _, let rows):
            if headers.contains(where: { containsNeedle($0, needle: needle) }) { return true }
            return rows.contains { row in
                row.contains { containsNeedle($0, needle: needle) }
            }
        case .codeBlock(_, let code):
            return containsNeedle(code, needle: needle)
        case .inlineVisual(let title, let html):
            return containsNeedle(title, needle: needle) || containsNeedle(html, needle: needle)
        case .outboundDraft(let draft):
            return containsNeedle(draft.subject, needle: needle)
                || containsNeedle(draft.body, needle: needle)
                || containsNeedle(draft.recipient, needle: needle)
        case .thematicBreak:
            return false
        }
    }
}

// MARK: - Code Block, Inline Code & Tool Call Display Helpers

public enum CodeBlockDisplayHelper {
    /// Normalizes hard tabs (`\t`) into spaces strictly for visual rendering so Tab-indented languages
    /// (Go, Swift, Makefiles) never overflow right margins or produce false blank lines under word-wrap.
    /// Original raw code should still be preserved for clipboard copy.
    public static func normalizeTabsForDisplay(_ code: String, tabWidth: Int = 2) -> String {
        guard code.contains("\t") else { return code }
        let spaces = String(repeating: " ", count: max(1, tabWidth))
        return code.replacingOccurrences(of: "\t", with: spaces)
    }
}

public enum MarkdownInlineCodeStylePolicy {
    /// Returns `true` only for short, single-token inline code spans that cannot soft-wrap across lines.
    /// Long paths or multi-word inline code spans omit `AttributedString.backgroundColor` so CoreText /
    /// SwiftUI `Text` never paints a solid trailing background bar to the right margin on line wrap.
    public static func shouldUseBackgroundPill(_ rawCode: String) -> Bool {
        let cleaned = rawCode.replacingOccurrences(of: "\u{200B}", with: "")
        guard !cleaned.isEmpty else { return false }
        if cleaned.count > 22 { return false }
        if cleaned.contains(where: { $0.isWhitespace || $0.isNewline }) { return false }
        return true
    }
}

public struct ToolCallFilePresentation: Sendable, Equatable {
    public let primaryTitle: String
    public let subtitle: String?
    public let isFilePath: Bool

    public init(primaryTitle: String, subtitle: String?, isFilePath: Bool) {
        self.primaryTitle = primaryTitle
        self.subtitle = subtitle
        self.isFilePath = isFilePath
    }
}

public enum ToolCallDisplayHelper {
    private static let fileToolNames: Set<String> = [
        "file", "read", "read_file", "view_file", "write", "write_file",
        "edit", "edit_file", "multiedit", "multi_edit", "patch", "apply_patch",
        "create_file", "delete_file", "replace_file_content", "list_dir"
    ]

    /// Unified duration formatting across tool group headers, rows, and inspector sheets:
    /// `< 1000ms` -> `420ms`, `>= 1000ms` -> `45.5s` / `121.9s`.
    public static func formatDuration(ms: Int) -> String {
        guard ms > 0 else { return "" }
        if ms >= 1000 {
            return String(format: "%.1fs", Double(ms) / 1000.0)
        }
        return "\(ms)ms"
    }

    /// Formats a tool call row so file operations prominently show the file's basename as primary title
    /// and its parent directory as middle-truncatable subtitle instead of `File ../../../../../...`.
    public static func formatRow(name: String, summary: String?) -> ToolCallFilePresentation {
        let trimmedSummary = summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmedSummary.isEmpty else {
            return ToolCallFilePresentation(primaryTitle: name, subtitle: nil, isFilePath: false)
        }

        let lowerName = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isFileNamedTool = fileToolNames.contains(lowerName)
            || lowerName.hasSuffix("_file")
            || lowerName.hasPrefix("file_")

        // Extract a candidate path if the tool is file-related OR summary looks like a clean file path
        let candidatePath = extractPath(from: trimmedSummary, requireFileTool: !isFileNamedTool)
        if let path = candidatePath {
            let normalized = path.replacingOccurrences(of: "\\", with: "/")
            let parts = normalized.split(separator: "/", omittingEmptySubsequences: true)
            if let last = parts.last, !last.isEmpty, last != "." && last != ".." {
                let basename = String(last)
                let parentParts = parts.dropLast()
                let parentPath: String? = {
                    guard !parentParts.isEmpty else { return nil }
                    let joined = parentParts.joined(separator: "/")
                    return normalized.hasPrefix("/") ? "/\(joined)" : joined
                }()
                let subtitle: String? = {
                    if let parentPath, !parentPath.isEmpty {
                        return "\(name) · \(parentPath)"
                    }
                    return name
                }()
                return ToolCallFilePresentation(primaryTitle: basename, subtitle: subtitle, isFilePath: true)
            }
        }

        return ToolCallFilePresentation(primaryTitle: name, subtitle: trimmedSummary, isFilePath: false)
    }

    private static func extractPath(from summary: String, requireFileTool: Bool) -> String? {
        // Strip optional leading verb like "Read " or "Edit "
        var candidate = summary
        if !requireFileTool {
            let prefixes = ["read ", "edit ", "write ", "view ", "file ", "open ", "create ", "delete "]
            let lower = candidate.lowercased()
            for p in prefixes where lower.hasPrefix(p) {
                candidate = String(candidate.dropFirst(p.count)).trimmingCharacters(in: .whitespaces)
                break
            }
        }
        // Reject multi-word shell commands or URLs
        if candidate.contains(" ") || candidate.contains("\n") { return nil }
        if candidate.hasPrefix("http://") || candidate.hasPrefix("https://") { return nil }
        guard candidate.contains("/") || candidate.contains("\\") else { return nil }
        // Strip optional :line suffix
        if let colonRange = candidate.range(of: #":\d+(?:-\d+)?$"#, options: .regularExpression) {
            candidate = String(candidate[..<colonRange.lowerBound])
        }
        return candidate.isEmpty ? nil : candidate
    }
}

// MARK: - Deterministic Markdown Transcript Exporter & Secret Redactor

public enum TranscriptExporter {
    private struct RedactionRule: Sendable {
        let regex: NSRegularExpression
        let template: String

        init?(_ pattern: String, options: NSRegularExpression.Options = [], template: String) {
            guard let compiled = try? NSRegularExpression(pattern: pattern, options: options) else {
                return nil
            }
            self.regex = compiled
            self.template = template
        }
    }

    private static let redactionRules: [RedactionRule] = [
        // 1. Multi-line PEM private keys
        RedactionRule(
            #"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"#,
            template: "[REDACTED_PRIVATE_KEY]"
        ),
        // 2. Bearer / Authorization header values
        RedactionRule(
            #"(?i)\b(authorization\s*:\s*bearer\s+|bearer\s+)[A-Za-z0-9._~+/=-]{12,}"#,
            template: "$1[REDACTED]"
        ),
        // 3. OpenAI / Anthropic / Stripe-style sk-* API keys
        RedactionRule(
            #"\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b"#,
            template: "[REDACTED_API_KEY]"
        ),
        // 4. GitHub PATs (classic & fine-grained)
        RedactionRule(
            #"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b"#,
            template: "[REDACTED_TOKEN]"
        ),
        // 5. AWS Access Key IDs
        RedactionRule(
            #"\bAKIA[0-9A-Z]{16}\b"#,
            template: "[REDACTED_AWS_KEY]"
        ),
        // 6. Slack tokens
        RedactionRule(
            #"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"#,
            template: "[REDACTED_TOKEN]"
        ),
        // 7. Google API keys
        RedactionRule(
            #"\bAIza[0-9A-Za-z_-]{35}\b"#,
            template: "[REDACTED_API_KEY]"
        ),
        // 8. Telegram bot tokens (<digits>:<35-char secret>)
        RedactionRule(
            #"\b[0-9]{8,10}:[A-Za-z0-9_-]{35}\b"#,
            template: "[REDACTED_TOKEN]"
        ),
        // 9. Key-value secret assignments (ENV / JSON / header style)
        RedactionRule(
            #"(?i)\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|COOKIE)[A-Z0-9_]*\s*[:=]\s*["']?)([^\s"'`,;]{8,})(["']?)"#,
            template: "$1[REDACTED]$3"
        ),
    ].compactMap { $0 }

    /// Belt-and-suspenders defensive secret redaction before copying or sharing any transcript text.
    public static func sanitizeSecrets(_ text: String) -> String {
        guard !text.isEmpty else { return text }
        var output = text
        for rule in redactionRules {
            let range = NSRange(output.startIndex..<output.endIndex, in: output)
            output = rule.regex.stringByReplacingMatches(
                in: output,
                options: [],
                range: range,
                withTemplate: rule.template
            )
        }
        return output
    }

    private struct ExportedToolCall {
        var name: String
        var summary: String?
        var durationMs: Int?
        var isError: Bool
    }

    /// Renders a clean, deterministic Markdown transcript for native iOS Share Sheet / clipboard export.
    public static func renderMarkdown(
        session: SessionSummary,
        botName: String?,
        events: [SessionEvent],
        nodeName: String? = nil,
        catalogContextWindowTokens: Int? = nil
    ) -> String {
        let resolvedBot = (botName?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? session.botId
        let metrics = SessionUsageMetrics(session: session, catalogContextWindowTokens: catalogContextWindowTokens)

        var lines: [String] = []
        lines.append("# \(sanitizeSecrets(session.displayTitle))")
        lines.append("")
        lines.append("- **Bot**: \(sanitizeSecrets(resolvedBot))")
        if let effort = session.effort, !effort.isEmpty {
            lines.append("- **Model**: `\(session.model)` · \(effort)")
        } else {
            lines.append("- **Model**: `\(session.model)`")
        }
        if let node = nodeName, !node.isEmpty {
            lines.append("- **Node**: \(sanitizeSecrets(node))")
        }
        if let branch = session.branchName, !branch.isEmpty {
            lines.append("- **Branch**: `\(sanitizeSecrets(branch))`")
        }
        lines.append("- **Progress**: \(session.turnCount) turns · \(session.stepCount) steps · Gen \(session.generation)")
        if metrics.hasTokenData {
            var tokenLine = "- **Tokens**: \(metrics.tokenBreakdownSummary)"
            if metrics.contextWindowTokens != nil {
                tokenLine += " · Context \(metrics.contextWindowSummary)"
            }
            lines.append(tokenLine)
        }
        lines.append("")
        lines.append("---")

        let sortedEvents = events.sorted { lhs, rhs in
            if lhs.seq != rhs.seq { return lhs.seq < rhs.seq }
            return lhs.createdAt < rhs.createdAt
        }

        let finalTurnIndices = Set(
            events
                .filter { $0.kind == "assistant_final" && $0.payload["superseded"]?.boolValue != true }
                .map(\.turnIndex)
        )

        var toolOrder: [String] = []
        var toolMap: [String: ExportedToolCall] = [:]

        func flushTools() {
            guard !toolOrder.isEmpty else { return }
            lines.append("")
            for key in toolOrder {
                guard let call = toolMap[key] else { continue }
                var parts: [String] = ["`\(call.name)`"]
                if call.isError {
                    parts.append("[failed]")
                }
                if let ms = call.durationMs {
                    parts.append("(\(ms)ms)")
                }
                if let summary = call.summary?.trimmingCharacters(in: .whitespacesAndNewlines), !summary.isEmpty {
                    let singleLine = summary.replacingOccurrences(of: "\n", with: " ")
                    parts.append("— \(sanitizeSecrets(String(singleLine.prefix(140))))")
                }
                lines.append("> Tool: \(parts.joined(separator: " "))")
            }
            toolOrder.removeAll()
            toolMap.removeAll()
        }

        for ev in sortedEvents {
            switch ev.kind {
            case "tool_start", "tool_call":
                let callId = ev.payload["toolCallId"]?.stringValue ?? ev.payload["callId"]?.stringValue
                let name = ev.payload["name"]?.stringValue ?? ev.payload["toolName"]?.stringValue ?? "tool"
                let key = callId ?? "\(name)-\(ev.seq)"
                let inputVal = ev.payload["input"]
                var summary: String? = ev.payload["summary"]?.stringValue ?? ev.payload["command"]?.stringValue
                if summary == nil, let inputVal {
                    for inputKey in ["toolSummary", "command", "CommandLine", "path"] {
                        if let str = inputVal[inputKey]?.stringValue {
                            summary = str
                            break
                        }
                    }
                }
                if toolMap[key] == nil { toolOrder.append(key) }
                toolMap[key] = ExportedToolCall(name: name, summary: summary, durationMs: nil, isError: false)

            case "tool_end", "tool_result":
                let callId = ev.payload["toolCallId"]?.stringValue ?? ev.payload["callId"]?.stringValue
                let name = ev.payload["name"]?.stringValue ?? ev.payload["toolName"]?.stringValue ?? "tool"
                let key: String
                if let callId, toolMap[callId] != nil {
                    key = callId
                } else if let match = toolOrder.last(where: { toolMap[$0]?.name == name && toolMap[$0]?.durationMs == nil }) {
                    key = match
                } else {
                    key = callId ?? "\(name)-\(ev.seq)"
                }
                let existing = toolMap[key]
                let isErr = (ev.payload["ok"]?.boolValue == false)
                    || (ev.payload["isError"]?.boolValue == true)
                    || (ev.payload["error"]?.stringValue != nil)
                let summary = existing?.summary ?? ev.payload["summary"]?.stringValue
                if toolMap[key] == nil { toolOrder.append(key) }
                toolMap[key] = ExportedToolCall(
                    name: existing?.name ?? name,
                    summary: summary,
                    durationMs: ev.payload["durationMs"]?.intValue,
                    isError: isErr
                )

            case "user_msg":
                flushTools()
                if let text = ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                    lines.append("")
                    lines.append("### User")
                    lines.append("")
                    lines.append(sanitizeSecrets(text))
                }

            case "user_steer":
                flushTools()
                if let text = ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                    lines.append("")
                    lines.append("### User (Steer)")
                    lines.append("")
                    lines.append(sanitizeSecrets(text))
                }

            case "child_report":
                flushTools()
                if let text = ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                    lines.append("")
                    lines.append("### Child Report")
                    lines.append("")
                    lines.append(sanitizeSecrets(text))
                }

            case "assistant_final":
                flushTools()
                if let text = ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                    lines.append("")
                    lines.append("### \(sanitizeSecrets(resolvedBot))")
                    lines.append("")
                    lines.append(sanitizeSecrets(text))
                }

            case "approval_req":
                flushTools()
                let tool = ev.payload["toolName"]?.stringValue ?? "tool"
                let summary = ev.payload["summary"]?.stringValue ?? ""
                lines.append("")
                lines.append("> **Approval Requested** (`\(tool)`): \(sanitizeSecrets(summary))")

            case "approval_res":
                flushTools()
                let decision = ev.payload["decision"]?.stringValue ?? "resolved"
                lines.append("")
                lines.append("> **Approval Decision**: `\(decision)`")

            case "decision_requested":
                flushTools()
                let title = ev.payload["title"]?.stringValue ?? "Decision"
                let question = ev.payload["question"]?.stringValue ?? ""
                lines.append("")
                lines.append("> **Decision Requested** (\(sanitizeSecrets(title))): \(sanitizeSecrets(question))")

            case "decision_answered":
                flushTools()
                let custom = ev.payload["customText"]?.stringValue
                let labels = ev.payload["selectedLabels"]?.arrayValue?.compactMap(\.stringValue) ?? []
                let answerText = (labels + (custom.map { [$0] } ?? [])).joined(separator: ", ")
                lines.append("")
                lines.append("> **Decision Answered**: \(sanitizeSecrets(answerText.isEmpty ? "Answered" : answerText))")

            case "session_rolled_over":
                flushTools()
                let reason = ev.payload["rolloverReason"]?.stringValue ?? ev.payload["reason"]?.stringValue ?? "context rollover"
                lines.append("")
                lines.append("> **Session Rolled Over**: \(sanitizeSecrets(reason))")

            case "error":
                flushTools()
                if !finalTurnIndices.contains(ev.turnIndex), let partial = ev.partialText {
                    lines.append("")
                    lines.append("### Assistant (Partial Output Before Error)")
                    lines.append("")
                    lines.append(sanitizeSecrets(partial))
                }
                let errText = ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "Turn error"
                lines.append("")
                lines.append("> **Error**: \(sanitizeSecrets(errText))")

            case "job_state" where ev.isInterruptedUnknownJobState:
                flushTools()
                if !finalTurnIndices.contains(ev.turnIndex), let partial = ev.partialText {
                    lines.append("")
                    lines.append("### Assistant (Partial Output Before Error)")
                    lines.append("")
                    lines.append(sanitizeSecrets(partial))
                }
                let errText = ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines)
                    ?? "Node reconnected without active run; retired without blind replay"
                lines.append("")
                lines.append("> **Error**: \(sanitizeSecrets(errText))")

            default:
                break
            }
        }

        flushTools()
        return lines.joined(separator: "\n").trimmingCharacters(in: .newlines) + "\n"
    }
}
