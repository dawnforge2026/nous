import Foundation

/// Parsed clickable file reference extracted from Markdown link `href`s or inline code spans.
/// Mirrors Web's `parseClickableFileRef` (`apps/web/src/components/MarkdownRenderer.tsx`)
/// while strictly rejecting dangerous URI schemes, remote `file://` hosts, and `..` traversal.
public struct ClickableFileRef: Sendable, Equatable, Hashable {
    /// Normalized filesystem path (`file://` stripped, Windows drive preserved, leading `./` stripped for relative).
    public let path: String
    /// True when `path` is an absolute POSIX (`/foo/...`) or Windows (`C:/foo/...`) path.
    public let isAbsolute: Bool
    /// Optional 1-indexed start line number (`#L12`, `#L12-L34`, `:42`).
    public let startLine: Int?
    /// Optional 1-indexed end line number (`#L12-L34`, `#L12-34`).
    public let endLine: Int?

    public init(
        path: String,
        isAbsolute: Bool,
        startLine: Int? = nil,
        endLine: Int? = nil
    ) {
        self.path = path
        self.isAbsolute = isAbsolute
        self.startLine = startLine
        self.endLine = endLine
    }

    /// Formats back into a canonical string preserving `#Lstart-Lend` suffixes.
    public var formatted: String {
        ClickableFileRefParser.format(self)
    }

    /// Last path component (filename) across POSIX and Windows separators.
    public var fileName: String {
        let trimmed = path.trimmingCharacters(in: CharacterSet(charactersIn: "/\\"))
        if let idx = trimmed.lastIndex(where: { $0 == "/" || $0 == "\\" }) {
            let next = trimmed.index(after: idx)
            if next < trimmed.endIndex {
                return String(trimmed[next...])
            }
        }
        return trimmed.isEmpty ? path : trimmed
    }

    /// Compact line suffix badge string (e.g. `L42` or `L12-L34`).
    public var lineRangeLabel: String? {
        guard let startLine else { return nil }
        if let endLine, endLine != startLine {
            return "L\(startLine)-L\(endLine)"
        }
        return "L\(startLine)"
    }
}

public enum ClickableFileRefParser {
    public static let dispatchScheme = "nous-file"

    private static let knownRootFilenames: Set<String> = [
        "package.json",
        "tsconfig.json",
        "cargo.toml",
        "cargo.lock",
        "readme.md",
        "agents.md",
        "dockerfile",
        "makefile",
        "license",
        "pnpm-workspace.yaml",
        "pnpm-lock.yaml",
        ".gitignore",
        ".env.example",
        "vite.config.ts",
        "vitest.config.ts",
    ]

    private static let relativeFileExtPathRegex = try! NSRegularExpression(
        pattern: #"^(?:\.?/)?(?:[a-zA-Z0-9._@-]+/)+[a-zA-Z0-9._@-]+\.[a-zA-Z0-9]{1,12}$"#
    )
    private static let explicitDotRelativeFilenameRegex = try! NSRegularExpression(
        pattern: #"^\./[a-zA-Z0-9._@-]+\.[a-zA-Z0-9]{1,12}$"#
    )
    private static let bareRelativeFilenameRegex = try! NSRegularExpression(
        pattern: #"^[a-zA-Z0-9._@-]+\.[a-zA-Z0-9]{1,12}$"#
    )
    private static let disallowedSchemesRegex = try! NSRegularExpression(
        pattern: #"^(?:https?|mailto|javascript|data|vbscript|blob|tel|nous-visual|nous-app|tauri|about|ftp):"#,
        options: [.caseInsensitive]
    )
    private static let anyUriSchemeRegex = try! NSRegularExpression(
        pattern: #"^[a-zA-Z][a-zA-Z0-9+.-]*:"#
    )
    private static let windowsDrivePrefixRegex = try! NSRegularExpression(
        pattern: #"^[a-zA-Z]:[\\/]"#
    )
    private static let windowsDriveFileUrlRegex = try! NSRegularExpression(
        pattern: #"^/[a-zA-Z]:/"#
    )
    private static let bareWindowsDriveRegex = try! NSRegularExpression(
        pattern: #"^[a-zA-Z]:$"#
    )
    private static let fileExtensionSuffixRegex = try! NSRegularExpression(
        pattern: #"\.[a-zA-Z0-9]{1,12}$"#
    )
    private static let hashLineSuffixRegex = try! NSRegularExpression(
        pattern: #"#L(\d+)(?:-L?(\d+))?$"#,
        options: [.caseInsensitive]
    )
    private static let colonLineSuffixRegex = try! NSRegularExpression(
        pattern: #":(\d+)(?:(?:-(\d+))|(?::\d+))?$"#
    )

    /// Parses a clickable file reference from a Markdown link `href` or inline code span.
    ///
    /// - Parameters:
    ///   - raw: Raw link target or inline code text.
    ///   - allowBareKnownFiles: Allows bare root filenames like `AGENTS.md`, `Cargo.toml`, `package.json`, `README.md`.
    ///   - allowBareRelativeFilename: Allows bare single-segment filenames like `other.md` (suitable for explicit Markdown link `href`s, disabled for inline code spans).
    public static func parse(
        _ raw: String,
        allowBareKnownFiles: Bool = true,
        allowBareRelativeFilename: Bool = false
    ) -> ClickableFileRef? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 1024 else { return nil }
        guard !containsControlCharacters(trimmed) else { return nil }
        if trimmed.hasPrefix("#") { return nil }
        if matches(disallowedSchemesRegex, in: trimmed) { return nil }

        let (base, startLine, endLine) = parseLineRangeSuffix(trimmed)
        guard !base.isEmpty else { return nil }

        // 1. `file://` URL (POSIX `/abs/...`, `file://localhost/...`, Windows `file:///C:/...`)
        if base.lowercased().hasPrefix("file://") {
            let withoutQuery: String
            if let qIdx = base.firstIndex(of: "?") {
                withoutQuery = String(base[..<qIdx])
            } else {
                withoutQuery = base
            }
            var rawRest = String(withoutQuery.dropFirst("file://".count))
            if rawRest.lowercased().hasPrefix("localhost/") {
                rawRest = String(rawRest.dropFirst("localhost".count))
            } else if !rawRest.hasPrefix("/") {
                // Reject remote/UNC hostnames like `file://evil.example.com/share/a.txt`
                return nil
            }

            guard let decodedRaw = rawRest.removingPercentEncoding,
                  !decodedRaw.isEmpty,
                  !containsControlCharacters(decodedRaw) else {
                return nil
            }
            let decoded = decodedRaw.replacingOccurrences(of: "\\", with: "/")

            var normalizedPath = decoded
            if matches(windowsDriveFileUrlRegex, in: normalizedPath) {
                normalizedPath = String(normalizedPath.dropFirst())
            }
            if normalizedPath.hasPrefix("/") {
                let strippedLeading = normalizedPath.drop(while: { $0 == "/" })
                normalizedPath = "/" + collapseSlashes(String(strippedLeading))
            } else {
                normalizedPath = collapseSlashes(normalizedPath)
            }
            normalizedPath = stripTrailingSlashes(normalizedPath)

            guard !normalizedPath.isEmpty,
                  normalizedPath != "/",
                  !matches(bareWindowsDriveRegex, in: normalizedPath) else {
                return nil
            }
            let segments = normalizedPath.split(separator: "/", omittingEmptySubsequences: true)
            if segments.contains(where: { $0 == ".." || $0 == "." }) {
                return nil
            }
            return ClickableFileRef(
                path: normalizedPath,
                isAbsolute: true,
                startLine: startLine,
                endLine: endLine
            )
        }

        // Reject any other unknown URI scheme (e.g. `custom:payload`), preserving Windows drive `C:\` / `C:/`
        if matches(anyUriSchemeRegex, in: base) && !matches(windowsDrivePrefixRegex, in: base) {
            return nil
        }

        // Reject whitespace in non-`file://` bare strings so prose isn't misclassified
        if base.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) }) {
            return nil
        }

        // Reject protocol-relative URLs like `//cdn.example.com/app.js` or UNC `\\server\share`
        if base.hasPrefix("//") || base.hasPrefix("\\\\") {
            return nil
        }

        // 2. Absolute Windows path (`C:/path/to/file.ts` or `C:\path\to\file.ts`)
        if matches(windowsDrivePrefixRegex, in: base) {
            let replaced = base.replacingOccurrences(of: "\\", with: "/")
            let normWin = stripTrailingSlashes(collapseSlashes(replaced))
            guard normWin.count > 3 else { return nil }
            let afterDrive = String(normWin.dropFirst(3))
            let segments = afterDrive.split(separator: "/", omittingEmptySubsequences: true)
            guard !segments.isEmpty, !segments.contains(where: { $0 == ".." || $0 == "." }) else {
                return nil
            }
            guard hasFileLikeBasename(normWin, allowBareKnownFiles: allowBareKnownFiles) else {
                return nil
            }
            return ClickableFileRef(
                path: normWin,
                isAbsolute: true,
                startLine: startLine,
                endLine: endLine
            )
        }

        // 3. Absolute POSIX path (`/path/to/file.ts`)
        if base.hasPrefix("/") {
            guard !base.contains("\\") else { return nil }
            let strippedLeading = base.drop(while: { $0 == "/" })
            let normPosix = stripTrailingSlashes("/" + collapseSlashes(String(strippedLeading)))
            let segments = normPosix.split(separator: "/", omittingEmptySubsequences: true)
            guard segments.count >= 2, !segments.contains(where: { $0 == ".." || $0 == "." }) else {
                return nil
            }
            guard hasFileLikeBasename(normPosix, allowBareKnownFiles: allowBareKnownFiles) else {
                return nil
            }
            return ClickableFileRef(
                path: normPosix,
                isAbsolute: true,
                startLine: startLine,
                endLine: endLine
            )
        }

        // 4. Repository-relative workspace path (`docs/rfc.md`, `./apps/ios/NousApp.swift`, `./other.md`, `AGENTS.md`)
        let hadExplicitDotSlash = base.hasPrefix("./")
        let relCandidate = hadExplicitDotSlash ? String(base.dropFirst(2)) : base
        guard !relCandidate.isEmpty,
              !relCandidate.hasPrefix("\\"),
              !relCandidate.contains(".."),
              !relCandidate.contains("\\") else {
            return nil
        }
        let segments = relCandidate.split(separator: "/", omittingEmptySubsequences: true)
        if segments.contains(where: { $0 == ".." || $0 == "." }) {
            return nil
        }

        if matches(relativeFileExtPathRegex, in: relCandidate)
            || (hadExplicitDotSlash && matches(explicitDotRelativeFilenameRegex, in: base))
            || (allowBareKnownFiles && knownRootFilenames.contains(relCandidate.lowercased()))
            || (allowBareRelativeFilename && matches(bareRelativeFilenameRegex, in: relCandidate))
        {
            return ClickableFileRef(
                path: relCandidate,
                isAbsolute: false,
                startLine: startLine,
                endLine: endLine
            )
        }

        return nil
    }

    public static func extractPath(
        _ raw: String,
        allowBareKnownFiles: Bool = true,
        allowBareRelativeFilename: Bool = false
    ) -> String? {
        parse(
            raw,
            allowBareKnownFiles: allowBareKnownFiles,
            allowBareRelativeFilename: allowBareRelativeFilename
        )?.path
    }

    public static func format(_ ref: ClickableFileRef) -> String {
        if let start = ref.startLine, let end = ref.endLine, end != start {
            return "\(ref.path)#L\(start)-L\(end)"
        }
        if let start = ref.startLine {
            return "\(ref.path)#L\(start)"
        }
        return ref.path
    }

    /// Resolves a relative link target (e.g. `other.md` or `sub/doc.md`) against the directory
    /// of a currently open document when navigating nested Markdown links.
    public static func resolvePath(_ ref: ClickableFileRef, relativeToFile currentFilePath: String?) -> String {
        if ref.isAbsolute {
            return ref.path
        }
        guard let currentFilePath = currentFilePath?.trimmingCharacters(in: .whitespacesAndNewlines),
              !currentFilePath.isEmpty else {
            return ref.path
        }
        let normalizedCurrent = currentFilePath.replacingOccurrences(of: "\\", with: "/")
        guard let slashIdx = normalizedCurrent.lastIndex(of: "/") else {
            return ref.path
        }
        let parentDir = String(normalizedCurrent[..<slashIdx])
        guard !parentDir.isEmpty else {
            return "/" + ref.path
        }
        return "\(parentDir)/\(ref.path)"
    }

    /// Encodes a parsed `ClickableFileRef` into an internal `nous-file://open?...` URL
    /// for safe transport through SwiftUI `AttributedString.link` & `OpenURLAction`.
    public static func encodeDispatchURL(for ref: ClickableFileRef) -> URL? {
        var comps = URLComponents()
        comps.scheme = dispatchScheme
        comps.host = "open"
        var items: [URLQueryItem] = [
            URLQueryItem(name: "path", value: ref.path),
            URLQueryItem(name: "abs", value: ref.isAbsolute ? "1" : "0"),
        ]
        if let start = ref.startLine {
            items.append(URLQueryItem(name: "startLine", value: "\(start)"))
        }
        if let end = ref.endLine {
            items.append(URLQueryItem(name: "endLine", value: "\(end)"))
        }
        comps.queryItems = items
        return comps.url
    }

    /// Decodes an internal `nous-file://open?...` URL back into a `ClickableFileRef`.
    public static func decodeDispatchURL(_ url: URL) -> ClickableFileRef? {
        guard url.scheme?.lowercased() == dispatchScheme,
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let items = comps.queryItems ?? []
        guard let path = items.first(where: { $0.name == "path" })?.value,
              !path.isEmpty else {
            return nil
        }
        let isAbs = items.first(where: { $0.name == "abs" })?.value == "1"
        let startLine = items.first(where: { $0.name == "startLine" })?.value.flatMap(Int.init)
        let endLine = items.first(where: { $0.name == "endLine" })?.value.flatMap(Int.init)
        return ClickableFileRef(
            path: path,
            isAbsolute: isAbs,
            startLine: startLine,
            endLine: endLine
        )
    }

    // MARK: - Private Helpers

    private static func containsControlCharacters(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            let v = scalar.value
            return v <= 0x1F || v == 0x7F
        }
    }

    private static func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
        let range = NSRange(text.startIndex..., in: text)
        return regex.firstMatch(in: text, range: range) != nil
    }

    private static func collapseSlashes(_ text: String) -> String {
        var result = ""
        result.reserveCapacity(text.count)
        var prevSlash = false
        for ch in text {
            if ch == "/" {
                if !prevSlash {
                    result.append(ch)
                    prevSlash = true
                }
            } else {
                result.append(ch)
                prevSlash = false
            }
        }
        return result
    }

    private static func stripTrailingSlashes(_ text: String) -> String {
        var out = text
        while out.count > 1 && out.hasSuffix("/") {
            out.removeLast()
        }
        return out
    }

    private static func parseLineRangeSuffix(_ input: String) -> (base: String, startLine: Int?, endLine: Int?) {
        var base = input
        var startLine: Int? = nil
        var endLine: Int? = nil

        let nsInput = base as NSString
        let fullRange = NSRange(location: 0, length: nsInput.length)

        // Match `#L12`, `#L12-L34`, `#L12-34`
        if let m = hashLineSuffixRegex.firstMatch(in: base, range: fullRange),
           let fullMatchRange = Range(m.range, in: base) {
            if m.numberOfRanges >= 2,
               let r1 = Range(m.range(at: 1), in: base),
               let s = Int(base[r1]),
               s >= 1 {
                startLine = s
                if m.numberOfRanges >= 3,
                   m.range(at: 2).location != NSNotFound,
                   let r2 = Range(m.range(at: 2), in: base),
                   let e = Int(base[r2]),
                   e >= 1 {
                    endLine = max(s, e)
                }
            }
            base = String(base[..<fullMatchRange.lowerBound])
            return (base, startLine, endLine)
        }

        // Strip non-line hash fragment on `file://` URLs (e.g. `file:///docs/a.md#section`)
        if base.lowercased().hasPrefix("file://"),
           let hashIdx = base.firstIndex(of: "#"),
           hashIdx > base.startIndex {
            base = String(base[..<hashIdx])
        }

        // Match `:42`, `:42:10`, or `:42-50` while preserving Windows drive letter `C:`
        let nsBase = base as NSString
        if let m = colonLineSuffixRegex.firstMatch(in: base, range: NSRange(location: 0, length: nsBase.length)),
           m.range.location > 1,
           let fullMatchRange = Range(m.range, in: base) {
            if m.numberOfRanges >= 2,
               let r1 = Range(m.range(at: 1), in: base),
               let s = Int(base[r1]),
               s >= 1 {
                startLine = s
                if m.numberOfRanges >= 3,
                   m.range(at: 2).location != NSNotFound,
                   let r2 = Range(m.range(at: 2), in: base),
                   let e = Int(base[r2]),
                   e >= 1 {
                    endLine = max(s, e)
                }
            }
            base = String(base[..<fullMatchRange.lowerBound])
        }

        return (base, startLine, endLine)
    }

    private static func hasFileLikeBasename(_ filePath: String, allowBareKnownFiles: Bool) -> Bool {
        let clean = filePath.trimmingCharacters(in: CharacterSet(charactersIn: "/\\"))
        let name: String
        if let sepIdx = clean.lastIndex(where: { $0 == "/" || $0 == "\\" }) {
            let next = clean.index(after: sepIdx)
            name = next < clean.endIndex ? String(clean[next...]) : ""
        } else {
            name = clean
        }
        guard !name.isEmpty, name != ".", name != ".." else { return false }
        if matches(fileExtensionSuffixRegex, in: name) {
            return true
        }
        if allowBareKnownFiles && knownRootFilenames.contains(name.lowercased()) {
            return true
        }
        return false
    }
}
