import Foundation

/// Converts Markdown into clean, readable plain text suitable for native multi-line `UITextView`
/// partial selection, preserving headings, bullet/numbered lists, checkboxes, table columns,
/// blockquotes, and fenced code content without noisy Markdown syntax markers.
public enum MarkdownPlainTextFormatter {
    public static func format(_ rawMarkdown: String) -> String {
        let trimmed = rawMarkdown.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        let blocks = MarkdownBlockParser.parse(trimmed)
        guard !blocks.isEmpty else {
            return stripInlineSyntax(trimmed)
        }
        let sections = blocks.compactMap { renderBlock($0, indent: "") }
        let joined = sections.joined(separator: "\n\n")
        return joined.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func renderBlock(_ block: MarkdownBlock, indent: String) -> String? {
        switch block.kind {
        case .heading(_, let text):
            let clean = stripInlineSyntax(text)
            return clean.isEmpty ? nil : "\(indent)\(clean)"

        case .paragraph(let text):
            let clean = stripInlineSyntax(text)
            return clean.isEmpty ? nil : prefixLines(clean, with: indent)

        case .list(let items):
            let rendered = items.compactMap { renderListItem($0, baseIndent: indent) }
            return rendered.isEmpty ? nil : rendered.joined(separator: "\n")

        case .blockquote, .blockquoteBlocks:
            guard let childBlocks = block.kind.resolvedBlockquoteBlocks else { return nil }
            let inner = childBlocks.compactMap { renderBlock($0, indent: "") }.joined(separator: "\n")
            guard !inner.isEmpty else { return nil }
            return prefixLines(inner, with: "\(indent)│ ")

        case .callout(let kind, let childBlocks):
            let label = kind.rawValue.uppercased()
            let inner = childBlocks.compactMap { renderBlock($0, indent: "") }.joined(separator: "\n")
            if inner.isEmpty {
                return "\(indent)[\(label)]"
            }
            return "\(indent)[\(label)]\n\(prefixLines(inner, with: "\(indent)│ "))"

        case .thematicBreak:
            return "\(indent)──────────"

        case .table(let headers, _, let rows):
            var outLines: [String] = []
            let cleanHeaders = headers.map { stripInlineSyntax($0) }
            if !cleanHeaders.isEmpty {
                outLines.append("\(indent)\(cleanHeaders.joined(separator: "  |  "))")
            }
            for row in rows {
                let cleanRow = row.map { stripInlineSyntax($0) }
                outLines.append("\(indent)\(cleanRow.joined(separator: "  |  "))")
            }
            return outLines.isEmpty ? nil : outLines.joined(separator: "\n")

        case .codeBlock(_, let code):
            let cleanCode = code.trimmingCharacters(in: .newlines)
            return cleanCode.isEmpty ? nil : prefixLines(cleanCode, with: indent)

        case .inlineVisual(let title, _):
            return title.isEmpty ? nil : "\(indent)[\(title)]"

        case .details(let summary, let innerBlocks):
            let head = stripInlineSyntax(summary)
            let body = innerBlocks.compactMap { renderBlock($0, indent: indent + "  ") }.joined(separator: "\n\n")
            if body.isEmpty {
                return head.isEmpty ? nil : "\(indent)\(head)"
            }
            return "\(indent)\(head)\n\(body)"

        case .outboundDraft(let draft):
            var parts: [String] = []
            if let subject = draft.subject, !subject.isEmpty {
                parts.append("\(indent)\(subject)")
            }
            if let body = draft.body, !body.isEmpty {
                parts.append(prefixLines(body, with: indent))
            }
            return parts.isEmpty ? nil : parts.joined(separator: "\n")
        }
    }

    private static func renderListItem(_ item: MarkdownListItem, baseIndent: String) -> String? {
        let levelIndent = baseIndent + String(repeating: "  ", count: max(0, item.indentLevel))
        let prefix: String
        if let checked = item.isChecked {
            prefix = checked ? "[✓] " : "[ ] "
        } else {
            prefix = "\(item.marker) "
        }
        let body = stripInlineSyntax(item.text)
        var lines: [String] = []
        if !body.isEmpty {
            let split = body.components(separatedBy: "\n")
            for (idx, line) in split.enumerated() {
                if idx == 0 {
                    lines.append("\(levelIndent)\(prefix)\(line)")
                } else {
                    lines.append("\(levelIndent)  \(line)")
                }
            }
        }
        if !item.nestedBlocks.isEmpty {
            let nested = item.nestedBlocks.compactMap { renderBlock($0, indent: levelIndent + "  ") }
            lines.append(contentsOf: nested)
        }
        return lines.isEmpty ? nil : lines.joined(separator: "\n")
    }

    private static func prefixLines(_ text: String, with prefix: String) -> String {
        guard !prefix.isEmpty else { return text }
        return text
            .components(separatedBy: "\n")
            .map { "\(prefix)\($0)" }
            .joined(separator: "\n")
    }

    /// Strips inline Markdown punctuation (`**`, `*`, `__`, `~~`, `` ` ``, `[label](url)`, `<mark>`).
    public static func stripInlineSyntax(_ text: String) -> String {
        var out = text
        // Images ![alt](url) -> alt
        out = out.replacingOccurrences(
            of: #"!\[([^\]]*)\]\([^)]+\)"#,
            with: "$1",
            options: .regularExpression
        )
        // Links [label](url) -> label
        out = out.replacingOccurrences(
            of: #"\[([^\]]+)\]\([^)]+\)"#,
            with: "$1",
            options: .regularExpression
        )
        // Highlight <mark>text</mark> -> text
        out = out.replacingOccurrences(
            of: #"</?mark\b[^>]*>"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        // Inline code `code` -> code
        out = out.replacingOccurrences(
            of: #"`([^`]+)`"#,
            with: "$1",
            options: .regularExpression
        )
        // Bold / italic / strikethrough markers
        out = out.replacingOccurrences(of: "***", with: "")
        out = out.replacingOccurrences(of: "**", with: "")
        out = out.replacingOccurrences(of: "__", with: "")
        out = out.replacingOccurrences(of: "~~", with: "")
        // Single-asterisk emphasis (*word* or *phrase*) without eating literal multiplication like 2 * 3
        out = out.replacingOccurrences(
            of: #"(?<!\S)\*([^*\n]+?)\*(?!\S)"#,
            with: "$1",
            options: .regularExpression
        )
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// MARK: - Unified Slash Hub & Inline Suggestion Builder

public enum UnifiedSlashSuggestion: Identifiable, Sendable, Equatable {
    case planMode(isPlanMode: Bool)
    case nativeCommand(ProviderSlashCommand)
    case promptTemplate(PromptTemplateSummary)

    public var id: String {
        switch self {
        case .planMode:
            return "plan-mode"
        case .nativeCommand(let cmd):
            return "cmd-\(cmd.name)"
        case .promptTemplate(let tpl):
            return "tpl-\(tpl.slug)"
        }
    }
}

public struct UnifiedSlashTokenMatch: Sendable, Equatable {
    /// Range in `composerText` covering the active `/query` token (including leading `/`).
    public let tokenRange: Range<String.Index>
    /// Query substring immediately following `/` (without the leading `/`).
    public let query: String
    /// `true` when the active `/` token starts at index 0; `false` when triggered mid-draft after whitespace/newline.
    public let isAtStart: Bool

    public init(tokenRange: Range<String.Index>, query: String, isAtStart: Bool) {
        self.tokenRange = tokenRange
        self.query = query
        self.isAtStart = isAtStart
    }
}

public enum UnifiedSlashHubHelper {
    /// Detects an active trailing `/query` trigger either at the start of `composerText`
    /// OR mid-draft immediately after whitespace or a newline (ignoring URLs and multi-segment file paths like `/usr/bin`).
    public static func activeSlashToken(in composerText: String) -> UnifiedSlashTokenMatch? {
        guard !composerText.isEmpty else { return nil }
        guard let lastChar = composerText.last, !lastChar.isWhitespace, !lastChar.isNewline else {
            return nil
        }

        let lastBoundary = composerText.lastIndex(where: { $0.isWhitespace || $0.isNewline })
        let tokenStart = lastBoundary.map { composerText.index(after: $0) } ?? composerText.startIndex
        let token = composerText[tokenStart...]
        guard token.hasPrefix("/") else { return nil }

        let query = String(token.dropFirst())
        // Avoid triggering on multi-segment filesystem paths such as `/usr/local/bin`
        guard !query.contains("/") else { return nil }

        return UnifiedSlashTokenMatch(
            tokenRange: tokenStart..<composerText.endIndex,
            query: query,
            isAtStart: tokenStart == composerText.startIndex
        )
    }

    /// Removes the active trailing `/query` token from `composerText` while preserving earlier draft text.
    public static func removingActiveSlashToken(from composerText: String) -> String {
        guard let match = activeSlashToken(in: composerText) else {
            return composerText
        }
        var updated = composerText
        updated.removeSubrange(match.tokenRange)
        if match.isAtStart {
            return updated.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return updated
    }

    /// Replaces the active trailing `/query` token with `replacement` (used when inserting prompt templates mid-draft).
    public static func replacingActiveSlashToken(
        in composerText: String,
        with replacement: String
    ) -> String {
        let trimmedReplacement = replacement.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let match = activeSlashToken(in: composerText) else {
            return PromptTemplateInterpolator.insertIntoDraft(
                existingDraft: composerText,
                renderedPrompt: trimmedReplacement
            )
        }
        var updated = composerText
        updated.replaceSubrange(match.tokenRange, with: trimmedReplacement)
        return updated
    }

    public static func matchesPlanMode(query: String) -> Bool {
        let q = normalizedQuery(query)
        if q.isEmpty { return true }
        return "plan".contains(q)
            || q.contains("plan")
            || "plan mode".contains(q)
            || "规划".contains(q)
            || "方案".contains(q)
            || "只读".contains(q)
    }

    public static func filterTemplates(
        _ templates: [PromptTemplateSummary],
        query: String,
        category: PromptTemplateCategory? = nil
    ) -> [PromptTemplateSummary] {
        let q = normalizedQuery(query)
        return templates.filter { tpl in
            if let category, tpl.category != category {
                return false
            }
            guard !q.isEmpty else { return true }
            return tpl.title.lowercased().contains(q)
                || tpl.slug.lowercased().contains(q)
                || tpl.description.lowercased().contains(q)
                || tpl.category.rawValue.lowercased().contains(q)
        }
    }

    /// Builds ordered inline `/` suggestions for the composer text field (supports both start-of-draft
    /// and mid-draft after whitespace/newline):
    /// 1. `/plan` when `supportsPlanToggle == true` and query matches
    /// 2. Matching native primary commands (excluding duplicate `/plan` toggle)
    /// 3. Matching prompt templates
    /// 4. Matching CLI skills
    public static func inlineSuggestions(
        composerText: String,
        hasActiveNativeCommand: Bool,
        capabilities: ProviderNativeCapabilitiesSnapshot?,
        templates: [PromptTemplateSummary],
        limit: Int = 8
    ) -> [UnifiedSlashSuggestion] {
        guard !hasActiveNativeCommand,
              let token = activeSlashToken(in: composerText) else {
            return []
        }

        let query = token.query
        var results: [UnifiedSlashSuggestion] = []

        let supportsPlan = capabilities?.supportsPlanToggle == true
        if supportsPlan && matchesPlanMode(query: query) {
            results.append(.planMode(isPlanMode: capabilities?.isPlanMode == true))
        }

        if let caps = capabilities {
            let filtered = caps.filteredCommands(query: query, includeSkillsWhenEmpty: false)
            for cmd in filtered.primary {
                if supportsPlan && ProviderNativeCapabilitiesSnapshot.isPlanToggleCommand(cmd) {
                    continue
                }
                results.append(.nativeCommand(cmd))
            }
            for tpl in filterTemplates(templates, query: query) {
                results.append(.promptTemplate(tpl))
            }
            for skill in filtered.skills {
                results.append(.nativeCommand(skill))
            }
        } else {
            for tpl in filterTemplates(templates, query: query) {
                results.append(.promptTemplate(tpl))
            }
        }

        return Array(results.prefix(max(1, limit)))
    }

    private static func normalizedQuery(_ raw: String) -> String {
        raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            .lowercased()
    }
}
