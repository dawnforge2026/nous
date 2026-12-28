import Foundation

// MARK: - Block-Level Markdown AST (Pure Foundation, Sendable, Testable)

public enum MarkdownTableAlignment: String, Sendable, Equatable {
    case leading
    case center
    case trailing
}

public struct MarkdownListItem: Sendable, Equatable, Identifiable {
    public let id: Int
    public let marker: String // "•", "1.", etc.
    public let isOrdered: Bool
    public let isChecked: Bool? // nil = normal item, false = [ ], true = [x]
    public let indentLevel: Int
    public let text: String

    public init(
        id: Int,
        marker: String,
        isOrdered: Bool,
        isChecked: Bool?,
        indentLevel: Int = 0,
        text: String
    ) {
        self.id = id
        self.marker = marker
        self.isOrdered = isOrdered
        self.isChecked = isChecked
        self.indentLevel = indentLevel
        self.text = text
    }
}

public enum MarkdownBlockKind: Sendable, Equatable {
    case heading(level: Int, text: String)
    case paragraph(text: String)
    case list(items: [MarkdownListItem])
    case blockquote(text: String)
    case thematicBreak
    case table(headers: [String], alignments: [MarkdownTableAlignment], rows: [[String]])
    case codeBlock(language: String, code: String)
}

public struct MarkdownBlock: Sendable, Equatable, Identifiable {
    public let id: Int
    public let kind: MarkdownBlockKind

    public init(id: Int, kind: MarkdownBlockKind) {
        self.id = id
        self.kind = kind
    }
}

/// Deterministic block-level Markdown parser supporting H1–H4 headings,
/// unordered/ordered/checkbox lists, blockquotes, thematic breaks, GFM pipe tables,
/// and fenced code blocks (including streaming unclosed fences).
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
                append(.codeBlock(language: fence.language, code: codeLines.joined(separator: "\n")))
                continue
            }

            // 2. Thematic break (---, ***, ___)
            if isThematicBreak(trimmed) {
                append(.thematicBreak)
                idx += 1
                continue
            }

            // 3. ATX Heading (# to ####)
            if let heading = parseHeading(trimmed) {
                append(.heading(level: heading.level, text: heading.text))
                idx += 1
                continue
            }

            // 4. GFM Pipe Table (header row + separator row)
            if idx + 1 < lines.count,
               let headerCells = parseTableRow(line),
               let alignments = parseTableSeparator(lines[idx + 1], expectedColumns: headerCells.count) {
                idx += 2
                var rows: [[String]] = []
                while idx < lines.count {
                    let rowLine = lines[idx]
                    let rowTrimmed = rowLine.trimmingCharacters(in: .whitespaces)
                    if rowTrimmed.isEmpty || !rowTrimmed.contains("|") {
                        break
                    }
                    if let cells = parseTableRow(rowLine) {
                        var padded = cells
                        while padded.count < headerCells.count { padded.append("") }
                        if padded.count > headerCells.count {
                            padded = Array(padded.prefix(headerCells.count))
                        }
                        rows.append(padded)
                        idx += 1
                    } else {
                        break
                    }
                }
                append(.table(headers: headerCells, alignments: alignments, rows: rows))
                continue
            }

            // 5. Blockquote (> ...)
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
                append(.blockquote(text: quoteLines.joined(separator: "\n")))
                continue
            }

            // 6. Lists (unordered, ordered, checkbox)
            if parseListItem(line, itemId: 0) != nil {
                var items: [MarkdownListItem] = []
                var itemIdx = 0
                while idx < lines.count {
                    if let item = parseListItem(lines[idx], itemId: itemIdx) {
                        items.append(item)
                        itemIdx += 1
                        idx += 1
                    } else {
                        break
                    }
                }
                append(.list(items: items))
                continue
            }

            // 7. Paragraph (accumulate until next blank line or block boundary)
            var paraLines: [String] = [line]
            idx += 1
            while idx < lines.count {
                let nextLine = lines[idx]
                let nextTrim = nextLine.trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty
                    || parseFenceStart(nextTrim) != nil
                    || isThematicBreak(nextTrim)
                    || parseHeading(nextTrim) != nil
                    || nextTrim.hasPrefix(">")
                    || parseListItem(nextLine, itemId: 0) != nil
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
            append(.paragraph(text: paraLines.joined(separator: "\n")))
        }

        return blocks
    }

    // MARK: - Block Matchers

    private static func parseFenceStart(_ trimmed: String) -> (markerChar: Character, markerCount: Int, language: String)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        var count = 0
        for ch in trimmed {
            if ch == first { count += 1 } else { break }
        }
        guard count >= 3 else { return nil }
        let rest = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
        if first == "`" && rest.contains("`") { return nil }
        let lang = rest.components(separatedBy: .whitespaces).first ?? ""
        return (first, count, lang)
    }

    private static func isFenceEnd(_ trimmed: String, markerChar: Character, minCount: Int) -> Bool {
        var count = 0
        for ch in trimmed {
            if ch == markerChar { count += 1 } else { return false }
        }
        return count >= minCount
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
        guard level >= 1 && level <= 4 else { return nil }
        let remainder = trimmed.dropFirst(level)
        guard remainder.first == " " || remainder.first == "\t" else { return nil }
        let text = String(remainder).trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        return (level, text)
    }

    private static func parseListItem(_ line: String, itemId: Int) -> MarkdownListItem? {
        var leadingSpaces = 0
        for ch in line {
            if ch == " " { leadingSpaces += 1 }
            else if ch == "\t" { leadingSpaces += 2 }
            else { break }
        }
        let indentLevel = min(3, leadingSpaces / 2)
        let trimmed = line.trimmingCharacters(in: .whitespaces)

        // Unordered: - , * , +
        if let first = trimmed.first, (first == "-" || first == "*" || first == "+"),
           trimmed.count >= 2 {
            let afterMarker = trimmed.dropFirst()
            if afterMarker.first == " " || afterMarker.first == "\t" {
                let body = String(afterMarker).trimmingCharacters(in: .whitespaces)
                // Checkbox task item: [ ] or [x] / [X]
                if body.hasPrefix("[ ] ") {
                    return MarkdownListItem(
                        id: itemId,
                        marker: "•",
                        isOrdered: false,
                        isChecked: false,
                        indentLevel: indentLevel,
                        text: String(body.dropFirst(4))
                    )
                } else if body.hasPrefix("[x] ") || body.hasPrefix("[X] ") {
                    return MarkdownListItem(
                        id: itemId,
                        marker: "•",
                        isOrdered: false,
                        isChecked: true,
                        indentLevel: indentLevel,
                        text: String(body.dropFirst(4))
                    )
                }
                return MarkdownListItem(
                    id: itemId,
                    marker: "•",
                    isOrdered: false,
                    isChecked: nil,
                    indentLevel: indentLevel,
                    text: body
                )
            }
        }

        // Ordered: 1. item
        var digitCount = 0
        for ch in trimmed {
            if ch.isNumber { digitCount += 1 } else { break }
        }
        if digitCount > 0 && digitCount <= 4 {
            let afterDigits = trimmed.dropFirst(digitCount)
            if afterDigits.hasPrefix(". ") || afterDigits.hasPrefix(") ") {
                let numStr = String(trimmed.prefix(digitCount))
                let body = String(afterDigits.dropFirst(2)).trimmingCharacters(in: .whitespaces)
                return MarkdownListItem(
                    id: itemId,
                    marker: "\(numStr).",
                    isOrdered: true,
                    isChecked: nil,
                    indentLevel: indentLevel,
                    text: body
                )
            }
        }

        return nil
    }

    private static func parseTableRow(_ line: String) -> [String]? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("|") else { return nil }
        var inner = trimmed
        if inner.hasPrefix("|") { inner = String(inner.dropFirst()) }
        if inner.hasSuffix("|") && !inner.hasSuffix("\\|") { inner = String(inner.dropLast()) }
        var cells: [String] = []
        var current = ""
        var escaped = false
        for ch in inner {
            if escaped {
                current.append(ch)
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if ch == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            } else {
                current.append(ch)
            }
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        guard cells.count >= 2 else { return nil }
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
/// Swift, TypeScript/JavaScript, Python, Rust, Go, Bash/Shell, JSON, and SQL.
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

    public static func tokenize(code: String, language: String) -> [CodeToken] {
        let lang = normalizeLanguage(language)
        if lang == "json" {
            return tokenizeJSON(code)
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

            // Numbers
            if c.isNumber && (i == 0 || !isIdentChar(chars[i - 1])) {
                flushPlain()
                let start = i
                while i < count && (chars[i].isNumber || chars[i] == "." || chars[i] == "_" || chars[i] == "x" || chars[i] == "X" || chars[i].isHexDigit) {
                    if chars[i] == "." && (i + 1 >= count || !chars[i + 1].isNumber) { break }
                    i += 1
                }
                tokens.append(CodeToken(kind: .number, text: String(chars[start..<i])))
                continue
            }

            // Identifiers, Keywords & Type Names
            if isIdentStart(c) || (lang == "swift" && c == "@") {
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
                // Look ahead for ':' to distinguish object key vs string value
                var j = i
                while j < count && (chars[j] == " " || chars[j] == "\t") { j += 1 }
                let isKey = j < count && chars[j] == ":"
                tokens.append(CodeToken(kind: isKey ? .property : .string, text: str))
                continue
            }
            if c.isNumber || (c == "-" && i + 1 < count && chars[i + 1].isNumber) {
                flushPlain()
                let start = i
                i += 1
                while i < count && (chars[i].isNumber || chars[i] == "." || chars[i] == "e" || chars[i] == "E" || chars[i] == "+" || chars[i] == "-") {
                    i += 1
                }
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
