import Foundation

/// Backdrop preset for viewing transparent/light/dark-stroke SVG graphics legibly.
public enum SvgBackdropMode: String, Sendable, Equatable, CaseIterable {
    case auto
    case checkerboard
    case light
    case dark

    public var englishLabel: String {
        switch self {
        case .auto: return "Auto"
        case .checkerboard: return "Grid"
        case .light: return "Light"
        case .dark: return "Dark"
        }
    }

    public var chineseLabel: String {
        switch self {
        case .auto: return "自动"
        case .checkerboard: return "棋盘"
        case .light: return "浅色"
        case .dark: return "深色"
        }
    }
}

public struct SvgSanitizeResult: Sendable, Equatable {
    public let ok: Bool
    public let svg: String?
    public let width: Int?
    public let height: Int?
    public let strippedFeatures: [String]
    public let error: String?

    public init(
        ok: Bool,
        svg: String?,
        width: Int?,
        height: Int?,
        strippedFeatures: [String],
        error: String?
    ) {
        self.ok = ok
        self.svg = svg
        self.width = width
        self.height = height
        self.strippedFeatures = strippedFeatures
        self.error = error
    }
}

/// Pure-Foundation SVG & Sandboxed Inline Visual helper shared across `NousCore` and `NousApp`.
/// Mirrors Web's `svg-renderer.ts` & `inline-visuals.ts` defense-in-depth rules:
/// - Zero-network SVG sanitization (strips `<script>`, `<foreignObject>`, `<iframe>`, `<object>`,
///   `<embed>`, external `<use>`, all `on*` handlers, `javascript:`/`vbscript:`/external URIs,
///   CSS `@import` and external `url(...)`; preserves safe `#id` fragments).
/// - Strict zero-network Inline Visual CSP (`default-src 'none'; script-src 'unsafe-inline';
///   style-src 'unsafe-inline'; img-src data:;`) matching `apps/web/src/lib/inline-visuals.ts`.
public enum SvgDiagramHelper {
    public static let inlineVisualCSP =
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;"

    private static let dangerousPairedTagRegex = try! NSRegularExpression(
        pattern: #"<(script|foreignObject|iframe|object|embed|applet|audio|video|portal|meta|base|link|handler|listener)\b[^>]*>[\s\S]*?</\1\s*>"#,
        options: [.caseInsensitive]
    )
    private static let dangerousSelfClosingTagRegex = try! NSRegularExpression(
        pattern: #"<(script|foreignObject|iframe|object|embed|applet|audio|video|portal|meta|base|link|handler|listener)\b[^>]*\/?>"#,
        options: [.caseInsensitive]
    )
    private static let useTagRegex = try! NSRegularExpression(
        pattern: #"<use\b([^>]*)(?:\/>|>([\s\S]*?)<\/use\s*>)"#,
        options: [.caseInsensitive]
    )
    private static let eventHandlerAttrRegex = try! NSRegularExpression(
        pattern: #"\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#,
        options: [.caseInsensitive]
    )
    private static let uriAttrRegex = try! NSRegularExpression(
        pattern: #"\s+((?:xlink:)?href|src|action|formaction|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#,
        options: [.caseInsensitive]
    )
    private static let styleBlockRegex = try! NSRegularExpression(
        pattern: #"<style\b([^>]*)>([\s\S]*?)<\/style\s*>"#,
        options: [.caseInsensitive]
    )
    private static let inlineStyleAttrRegex = try! NSRegularExpression(
        pattern: #"\s+style\s*=\s*(?:"([^"]*)"|'([^']*)')"#,
        options: [.caseInsensitive]
    )
    private static let svgOpenTagRegex = try! NSRegularExpression(
        pattern: #"<svg\b([^>]*)>"#,
        options: [.caseInsensitive]
    )
    private static let xmlPreambleRegex = try! NSRegularExpression(
        pattern: #"^(?:<\?xml[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->|\s)+"#,
        options: [.caseInsensitive]
    )
    private static let cssImportRegex = try! NSRegularExpression(
        pattern: #"@import\b[^;]*(?:;|$)"#,
        options: [.caseInsensitive]
    )
    private static let cssExpressionRegex = try! NSRegularExpression(
        pattern: #"expression\s*\([^)]*\)"#,
        options: [.caseInsensitive]
    )
    private static let cssUrlRegex = try! NSRegularExpression(
        pattern: #"url\(\s*(['"]?)([^)'"]*)\1\s*\)"#,
        options: [.caseInsensitive]
    )
    private static let localFragmentRegex = try! NSRegularExpression(
        pattern: #"^#[a-zA-Z_][a-zA-Z0-9_.:-]*$"#
    )
    private static let safeRasterDataUriRegex = try! NSRegularExpression(
        pattern: #"^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$"#,
        options: [.caseInsensitive]
    )
    private static let viewBoxRegex = try! NSRegularExpression(
        pattern: #"\bviewBox\s*=\s*(?:"\s*[-+]?[\d.]+[\s,]+[-+]?[\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"|'\s*[-+]?[\d.]+[\s,]+[-+]?[\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*')"#,
        options: [.caseInsensitive]
    )

    public static func normalizeSource(_ raw: String) -> String {
        raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func isSvgCodeBlock(language: String, code: String) -> Bool {
        let lang = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lang == "svg" { return true }
        if lang == "xml" {
            let norm = normalizeSource(code)
            let stripped = stripLeadingXmlPreamble(norm)
            let lower = stripped.lowercased()
            return lower.hasPrefix("<svg ") || lower.hasPrefix("<svg>") || lower.hasPrefix("<svg/") || lower.hasPrefix("<svg\n") || lower.hasPrefix("<svg\t")
        }
        return false
    }

    public static func isSvgFile(mimeType: String?, fileNameOrPath: String?) -> Bool {
        if let mime = mimeType?.split(separator: ";").first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           mime == "image/svg+xml" {
            return true
        }
        if let candidate = fileNameOrPath?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           candidate.hasSuffix(".svg") {
            return true
        }
        return false
    }

    public static func backdropBackgroundHex(
        backdrop: SvgBackdropMode,
        theme: MermaidRenderTheme
    ) -> String {
        switch backdrop {
        case .light: return "#FFFFFF"
        case .dark: return "#131519"
        case .auto: return MermaidDiagramHelper.surfaceBackgroundHex(for: theme)
        case .checkerboard: return theme == .dark ? "#1A1D24" : "#F3F4F6"
        }
    }

    public static func backdropBackgroundRGB(
        backdrop: SvgBackdropMode,
        theme: MermaidRenderTheme
    ) -> MermaidRGB {
        switch backdrop {
        case .light: return MermaidRGB(r: 0xFF, g: 0xFF, b: 0xFF)
        case .dark: return MermaidRGB(r: 0x13, g: 0x15, b: 0x19)
        case .auto: return MermaidDiagramHelper.surfaceBackgroundRGB(for: theme)
        case .checkerboard:
            return theme == .dark
                ? MermaidRGB(r: 0x1A, g: 0x1D, b: 0x24)
                : MermaidRGB(r: 0xF3, g: 0xF4, b: 0xF6)
        }
    }

    public static func cacheKey(
        svg: String,
        backdrop: SvgBackdropMode,
        theme: MermaidRenderTheme,
        widthBucket: Int
    ) -> String {
        "svg\u{0}\(theme.rawValue)\u{0}\(backdrop.rawValue)\u{0}\(widthBucket)\u{0}\(normalizeSource(svg))"
    }

    /// Detects whether raw streaming Markdown currently ends inside an unclosed `svg`
    /// or `<svg`-rooted `xml` fenced code block.
    public static func extractUnclosedTrailingSvgSource(from rawMarkdown: String) -> String? {
        guard !rawMarkdown.isEmpty else { return nil }
        let lines = rawMarkdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")

        var openFenceChar: Character? = nil
        var openFenceLen = 0
        var openLang = ""
        var blockLines: [String] = []

        for line in lines {
            let trimmedStart = dropUpToThreeSpaces(line)
            if let fenceChar = openFenceChar {
                if isClosingFence(trimmedStart, char: fenceChar, minLength: openFenceLen) {
                    openFenceChar = nil
                    openFenceLen = 0
                    openLang = ""
                    blockLines = []
                } else {
                    blockLines.append(line)
                }
            } else if let opening = parseOpeningFence(trimmedStart) {
                openFenceChar = opening.char
                openFenceLen = opening.length
                openLang = opening.language
                blockLines = []
            }
        }

        guard openFenceChar != nil else { return nil }
        let content = normalizeSource(blockLines.joined(separator: "\n"))
        if openLang == "svg" { return content }
        if openLang == "xml" {
            let stripped = stripLeadingXmlPreamble(content).lowercased()
            if stripped.hasPrefix("<svg") || content.lowercased().hasPrefix("<?xml") {
                return content
            }
        }
        return nil
    }

    public static func sanitizeSvgMarkup(_ raw: String) -> SvgSanitizeResult {
        let normalized = normalizeSource(raw)
        guard !normalized.isEmpty else {
            return SvgSanitizeResult(ok: false, svg: nil, width: nil, height: nil, strippedFeatures: [], error: "Empty SVG markup")
        }

        // Remove prolog, DOCTYPE, comments
        var markup = replaceAll(normalized, pattern: #"<\?xml[\s\S]*?\?>"#, with: "")
        markup = replaceAll(markup, pattern: #"<!DOCTYPE[\s\S]*?>"#, with: "")
        markup = replaceAll(markup, pattern: #"<!--[\s\S]*?-->"#, with: "")
        markup = markup.trimmingCharacters(in: .whitespacesAndNewlines)

        let nsMarkup = markup as NSString
        guard let openMatch = svgOpenTagRegex.firstMatch(in: markup, range: NSRange(location: 0, length: nsMarkup.length)),
              let openRange = Range(openMatch.range, in: markup) else {
            return SvgSanitizeResult(ok: false, svg: nil, width: nil, height: nil, strippedFeatures: [], error: "Missing <svg> root element")
        }

        guard let closeRange = markup.range(of: "</svg>", options: [.caseInsensitive, .backwards]),
              closeRange.lowerBound >= openRange.lowerBound else {
            return SvgSanitizeResult(ok: false, svg: nil, width: nil, height: nil, strippedFeatures: [], error: "Missing closing </svg> tag")
        }

        markup = String(markup[openRange.lowerBound..<closeRange.upperBound])

        var stripped = Set<String>()

        // 1. Strip dangerous paired & self-closing tags
        markup = replaceRegexMatches(in: markup, regex: dangerousPairedTagRegex) { match, str in
            if let tagRange = Range(match.range(at: 1), in: str) {
                stripped.insert(String(str[tagRange]).lowercased())
            }
            return ""
        }
        markup = replaceRegexMatches(in: markup, regex: dangerousSelfClosingTagRegex) { match, str in
            if let tagRange = Range(match.range(at: 1), in: str) {
                stripped.insert(String(str[tagRange]).lowercased())
            }
            return ""
        }

        // 2. Strip external <use> references while preserving safe `#id` fragments
        markup = replaceRegexMatches(in: markup, regex: useTagRegex) { match, str in
            let full = String(str[Range(match.range, in: str)!])
            guard let attrsRange = Range(match.range(at: 1), in: str) else { return full }
            let attrs = String(str[attrsRange])
            if let hrefVal = extractFirstHrefValue(from: attrs), !hrefVal.isEmpty, !isSafeLocalFragment(hrefVal) {
                stripped.insert("external-use")
                return ""
            }
            return full
        }

        // 3. Strip all inline event handlers (on*=...)
        markup = replaceRegexMatches(in: markup, regex: eventHandlerAttrRegex) { _, _ in
            stripped.insert("event-handler")
            return ""
        }

        // 4. Strip disallowed URIs on href / xlink:href / src / action / data
        markup = replaceRegexMatches(in: markup, regex: uriAttrRegex) { match, str in
            let full = String(str[Range(match.range, in: str)!])
            let val = extractMatchGroup(match, in: str, groups: [2, 3, 4]) ?? ""
            if isAllowedSvgUri(val) {
                return full
            }
            stripped.insert("disallowed-uri")
            return ""
        }

        // 5. Sanitize <style> blocks and inline style="..."
        markup = replaceRegexMatches(in: markup, regex: styleBlockRegex) { match, str in
            let attrs = extractMatchGroup(match, in: str, groups: [1]) ?? ""
            let body = extractMatchGroup(match, in: str, groups: [2]) ?? ""
            let clean = sanitizeCss(body, stripped: &stripped)
            return "<style\(attrs)>\(clean)</style>"
        }
        markup = replaceRegexMatches(in: markup, regex: inlineStyleAttrRegex) { match, str in
            let rawCss = extractMatchGroup(match, in: str, groups: [1, 2]) ?? ""
            let clean = sanitizeCss(rawCss, stripped: &stripped)
            let escaped = clean.replacingOccurrences(of: "\"", with: "&quot;")
            return " style=\"\(escaped)\""
        }

        // 6. Ensure xmlns, optional xmlns:xlink, and valid dimensions/viewBox
        let refreshedNS = markup as NSString
        guard let rootMatch = svgOpenTagRegex.firstMatch(in: markup, range: NSRange(location: 0, length: refreshedNS.length)),
              let rootFullRange = Range(rootMatch.range, in: markup),
              let rootAttrsRange = Range(rootMatch.range(at: 1), in: markup) else {
            return SvgSanitizeResult(ok: false, svg: nil, width: nil, height: nil, strippedFeatures: Array(stripped).sorted(), error: "Invalid <svg> root")
        }

        var rootAttrs = String(markup[rootAttrsRange])
        if rootAttrs.range(of: #"\bxmlns\s*="#, options: [.regularExpression, .caseInsensitive]) == nil {
            rootAttrs = " xmlns=\"http://www.w3.org/2000/svg\"\(rootAttrs)"
        }
        if markup.range(of: "xlink:", options: .caseInsensitive) != nil,
           rootAttrs.range(of: #"\bxmlns:xlink\s*="#, options: [.regularExpression, .caseInsensitive]) == nil {
            rootAttrs += " xmlns:xlink=\"http://www.w3.org/1999/xlink\""
        }

        let vbDims = parseViewBox(rootAttrs)
        let attrW = parseNumericLengthAttr(rootAttrs, name: "width")
        let attrH = parseNumericLengthAttr(rootAttrs, name: "height")
        let finalW = attrW ?? vbDims?.width
        let finalH = attrH ?? vbDims?.height

        if vbDims == nil, let w = attrW, let h = attrH {
            rootAttrs += " viewBox=\"0 0 \(w) \(h)\""
        }
        if attrW == nil, let vb = vbDims {
            rootAttrs += " width=\"\(vb.width)\""
        }
        if attrH == nil, let vb = vbDims {
            rootAttrs += " height=\"\(vb.height)\""
        }

        markup = "<svg\(rootAttrs)>\(markup[rootFullRange.upperBound...])"

        return SvgSanitizeResult(
            ok: true,
            svg: markup,
            width: finalW,
            height: finalH,
            strippedFeatures: Array(stripped).sorted(),
            error: nil
        )
    }

    /// Builds a strictly isolated zero-network HTML document for `InlineVisualCardView` on iOS.
    /// Neutralizes attacker `<meta http-equiv="content-security-policy">` & `<base>` tags,
    /// injects exact `inlineVisualCSP`, harmonizes `NousTheme` Light/Dark tokens, and reports
    /// bounded body height via `window.webkit.messageHandlers.nousVisualResize`.
    public static func buildSandboxedInlineVisualHTML(
        rawHtml: String,
        theme: MermaidRenderTheme
    ) -> String {
        var sanitized = replaceAll(
            rawHtml,
            pattern: #"<meta[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>"#,
            with: ""
        )
        sanitized = replaceAll(sanitized, pattern: #"<base\b[^>]*>"#, with: "")

        let isDark = theme == .dark
        let bg = isDark ? "#13161C" : "#FFFFFF"
        let fg = isDark ? "#ECEEF2" : "#111827"
        let muted = isDark ? "#A1A8B8" : "#4B5563"
        let border = isDark ? "rgba(255, 255, 255, 0.12)" : "#E5E7EB"
        let surface = isDark ? "#181C24" : "#F8FAFC"
        let accent = isDark ? "#60A5FA" : "#1D4ED8"
        let scheme = isDark ? "dark" : "light"

        return """
        <!doctype html>
        <html lang="en" data-theme="\(scheme)">
        <head>
          <meta charset="UTF-8" />
          <meta http-equiv="Content-Security-Policy" content="\(inlineVisualCSP)" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
          <style>
            :root {
              color-scheme: \(scheme);
              --bg: \(bg);
              --bg-surface: \(surface);
              --fg: \(fg);
              --muted: \(muted);
              --border: \(border);
              --accent: \(accent);
            }
            * { box-sizing: border-box; }
            html, body {
              margin: 0;
              padding: 0;
              height: auto;
              min-height: 0;
              background: var(--bg);
              color: var(--fg);
            }
            body {
              display: flow-root;
              padding: 14px;
              font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif;
              font-size: 13px;
              line-height: 1.5;
              overflow-x: auto;
            }
          </style>
        </head>
        <body>
        \(sanitized)
        <script>
        (function(){
          function report(){
            var rect = document.body ? document.body.getBoundingClientRect() : null;
            var h = rect ? Math.ceil(rect.height) : 0;
            if (h > 0 && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nousVisualResize) {
              window.webkit.messageHandlers.nousVisualResize.postMessage({ height: h });
            }
          }
          window.addEventListener("load", report);
          if (typeof ResizeObserver !== "undefined" && document.body) {
            new ResizeObserver(report).observe(document.body);
          }
          setTimeout(report, 60);
        })();
        </script>
        </body>
        </html>
        """
    }

    // MARK: - Private Helpers

    private static func stripLeadingXmlPreamble(_ input: String) -> String {
        let ns = input as NSString
        let range = NSRange(location: 0, length: ns.length)
        return xmlPreambleRegex.stringByReplacingMatches(in: input, range: range, withTemplate: "")
    }

    private static func isSafeLocalFragment(_ val: String) -> Bool {
        let t = val.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        let ns = t as NSString
        return localFragmentRegex.firstMatch(in: t, range: NSRange(location: 0, length: ns.length)) != nil
    }

    private static func isAllowedSvgUri(_ val: String) -> Bool {
        let t = val.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return true }
        if isSafeLocalFragment(t) { return true }
        let ns = t as NSString
        return safeRasterDataUriRegex.firstMatch(in: t, range: NSRange(location: 0, length: ns.length)) != nil
    }

    private static func extractFirstHrefValue(from attrs: String) -> String? {
        let ns = attrs as NSString
        guard let match = uriAttrRegex.firstMatch(in: attrs, range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        return extractMatchGroup(match, in: attrs, groups: [2, 3, 4])
    }

    private static func sanitizeCss(_ css: String, stripped: inout Set<String>) -> String {
        var out = replaceRegexMatches(in: css, regex: cssImportRegex) { _, _ in
            stripped.insert("@import")
            return ""
        }
        out = replaceRegexMatches(in: out, regex: cssExpressionRegex) { _, _ in
            stripped.insert("css-expression")
            return "none"
        }
        out = replaceRegexMatches(in: out, regex: cssUrlRegex) { match, str in
            let full = String(str[Range(match.range, in: str)!])
            let inner = (extractMatchGroup(match, in: str, groups: [2]) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if inner.hasPrefix("#") {
                return full
            }
            stripped.insert("external-css-url")
            return "none"
        }
        return out
    }

    private static func parseViewBox(_ attrs: String) -> (width: Int, height: Int)? {
        let ns = attrs as NSString
        guard let match = viewBoxRegex.firstMatch(in: attrs, range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        let wStr = extractMatchGroup(match, in: attrs, groups: [1, 3])
        let hStr = extractMatchGroup(match, in: attrs, groups: [2, 4])
        if let w = wStr.flatMap(Double.init), let h = hStr.flatMap(Double.init), w > 0, h > 0 {
            return (Int(ceil(w)), Int(ceil(h)))
        }
        return nil
    }

    private static func parseNumericLengthAttr(_ attrs: String, name: String) -> Int? {
        guard let regex = try? NSRegularExpression(
            pattern: "\\b\(name)\\s*=\\s*(?:\"([\\d.]+)(?:px)?\"|'([\\d.]+)(?:px)?')",
            options: [.caseInsensitive]
        ) else { return nil }
        let ns = attrs as NSString
        guard let match = regex.firstMatch(in: attrs, range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        let valStr = extractMatchGroup(match, in: attrs, groups: [1, 2])
        if let v = valStr.flatMap(Double.init), v > 0 {
            return Int(ceil(v))
        }
        return nil
    }

    private static func extractMatchGroup(_ match: NSTextCheckingResult, in str: String, groups: [Int]) -> String? {
        for idx in groups {
            if idx < match.numberOfRanges,
               match.range(at: idx).location != NSNotFound,
               let range = Range(match.range(at: idx), in: str) {
                return String(str[range])
            }
        }
        return nil
    }

    private static func replaceAll(_ input: String, pattern: String, with template: String) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
            return input
        }
        let ns = input as NSString
        return regex.stringByReplacingMatches(in: input, range: NSRange(location: 0, length: ns.length), withTemplate: template)
    }

    private static func replaceRegexMatches(
        in input: String,
        regex: NSRegularExpression,
        transform: (NSTextCheckingResult, String) -> String
    ) -> String {
        let ns = input as NSString
        let matches = regex.matches(in: input, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return input }
        var result = ""
        var lastEnd = input.startIndex
        for match in matches {
            guard let range = Range(match.range, in: input) else { continue }
            result.append(contentsOf: input[lastEnd..<range.lowerBound])
            result.append(transform(match, input))
            lastEnd = range.upperBound
        }
        result.append(contentsOf: input[lastEnd...])
        return result
    }

    private static func dropUpToThreeSpaces(_ line: String) -> String {
        var idx = line.startIndex
        var dropped = 0
        while idx < line.endIndex && dropped < 3 && (line[idx] == " " || line[idx] == "\t") {
            idx = line.index(after: idx)
            dropped += 1
        }
        return String(line[idx...])
    }

    private static func parseOpeningFence(_ line: String) -> (char: Character, length: Int, language: String)? {
        guard let first = line.first, first == "`" || first == "~" else { return nil }
        var count = 0
        var idx = line.startIndex
        while idx < line.endIndex && line[idx] == first {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= 3 else { return nil }
        let rest = String(line[idx...]).trimmingCharacters(in: .whitespaces)
        if first == "`" && rest.contains("`") { return nil }
        let lang = rest.components(separatedBy: .whitespaces).first?.lowercased() ?? ""
        return (first, count, lang)
    }

    private static func isClosingFence(_ line: String, char: Character, minLength: Int) -> Bool {
        var count = 0
        var idx = line.startIndex
        while idx < line.endIndex && line[idx] == char {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= minLength else { return false }
        return line[idx...].trimmingCharacters(in: .whitespaces).isEmpty
    }
}
