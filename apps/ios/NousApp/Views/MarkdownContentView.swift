import ImageIO
import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Density & Caches

enum MarkdownDensity: Sendable, Equatable {
    case regular
    case compact
}

private final class ParsedMarkdownBlocksBox: NSObject {
    let blocks: [MarkdownBlock]
    init(_ blocks: [MarkdownBlock]) {
        self.blocks = blocks
    }
}

private enum MarkdownBlockCache {
    @MainActor private static let cache: NSCache<NSString, ParsedMarkdownBlocksBox> = {
        let c = NSCache<NSString, ParsedMarkdownBlocksBox>()
        c.countLimit = 96
        c.totalCostLimit = 3 * 1024 * 1024
        return c
    }()

    @MainActor static func blocks(for text: String, bypassCache: Bool) -> [MarkdownBlock] {
        guard !text.isEmpty else { return [] }
        if bypassCache {
            return MarkdownBlockParser.parse(text)
        }
        let key = text as NSString
        if let hit = cache.object(forKey: key) {
            return hit.blocks
        }
        let parsed = MarkdownBlockParser.parse(text)
        cache.setObject(ParsedMarkdownBlocksBox(parsed), forKey: key, cost: text.utf8.count)
        return parsed
    }
}

private final class HighlightedCodeBox: NSObject {
    let attributed: AttributedString
    init(_ attributed: AttributedString) {
        self.attributed = attributed
    }
}

private enum CodeHighlightCache {
    @MainActor private static let cache: NSCache<NSString, HighlightedCodeBox> = {
        let c = NSCache<NSString, HighlightedCodeBox>()
        c.countLimit = 128
        c.totalCostLimit = 4 * 1024 * 1024
        return c
    }()

    @MainActor static func highlighted(code: String, language: String) -> AttributedString {
        let key = "\(language)\u{0}\(code)" as NSString
        if let hit = cache.object(forKey: key) {
            return hit.attributed
        }
        let tokens = CodeSyntaxTokenizer.tokenize(code: code, language: language)
        var result = AttributedString()
        for token in tokens {
            var part = AttributedString(token.text)
            part.font = .system(.caption, design: .monospaced)
            switch token.kind {
            case .plain: part.foregroundColor = NousTheme.inkPrimary
            case .keyword: part.foregroundColor = NousTheme.syntaxKeyword
            case .string: part.foregroundColor = NousTheme.syntaxString
            case .comment: part.foregroundColor = NousTheme.syntaxComment
            case .number: part.foregroundColor = NousTheme.syntaxNumber
            case .typeName: part.foregroundColor = NousTheme.syntaxType
            case .property: part.foregroundColor = NousTheme.syntaxProperty
            case .diffAdded: part.foregroundColor = NousTheme.ok
            case .diffRemoved: part.foregroundColor = NousTheme.danger
            case .diffHunk: part.foregroundColor = NousTheme.accent
            }
            result.append(part)
        }
        cache.setObject(HighlightedCodeBox(result), forKey: key, cost: code.utf8.count)
        return result
    }
}

private struct InspectedFileLink: Identifiable, Equatable {
    let id = UUID()
    let path: String
    let lineFragment: String?

    var copyText: String {
        if let lineFragment, !lineFragment.isEmpty {
            return "\(path)#\(lineFragment)"
        }
        return path
    }
}

// MARK: - Block-Level Markdown Content View

/// True block-level Calm Precision SwiftUI Markdown renderer backed by `MarkdownBlockParser`
/// & `CodeSyntaxTokenizer`:
/// - H1–H6 headings (with hairline rule under H2), nested/multi-line/checkbox lists,
///   recursive accent-rail blockquotes, `<details>` disclosures, `<!-- OUTBOUND_DRAFT -->` cards
/// - Horizontally scrollable GFM Markdown Tables with trailing fade gradient & Copy button
/// - Cached syntax-highlighted fenced code blocks (16+ languages + tinted `diff` lines),
///   auto-collapse >24 lines, wrap toggle & enlarged touch targets
/// - Interactive `file://` link sheet (Copy Path + line reference)
/// - Memory-safe ImageIO-downsampled `HubAuthenticatedImage` + native-dismiss `ImageLightboxSheet`
struct MarkdownContentView: View, Equatable {
    let text: String
    var artifacts: [ArtifactRef] = []
    var store: MultiHubStore? = nil
    var density: MarkdownDensity = .regular
    var isStreaming: Bool = false

    @State private var lightboxArtifact: ArtifactRef? = nil
    @State private var inspectedFileLink: InspectedFileLink? = nil

    nonisolated static func == (lhs: MarkdownContentView, rhs: MarkdownContentView) -> Bool {
        lhs.text == rhs.text
            && lhs.artifacts == rhs.artifacts
            && lhs.density == rhs.density
            && lhs.isStreaming == rhs.isStreaming
    }

    private var blocks: [MarkdownBlock] {
        MarkdownBlockCache.blocks(for: text, bypassCache: isStreaming)
    }

    private var imageArtifacts: [ArtifactRef] {
        artifacts.filter { $0.mime.lowercased().hasPrefix("image/") }
    }

    private var blockSpacing: CGFloat {
        density == .regular ? 10 : 7
    }

    var body: some View {
        VStack(alignment: .leading, spacing: blockSpacing) {
            renderBlocks(blocks, inQuote: false)

            if !imageArtifacts.isEmpty {
                ArtifactThumbnailStrip(artifacts: imageArtifacts, store: store) { tapped in
                    lightboxArtifact = tapped
                }
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            if url.scheme?.lowercased() == "file" {
                let path = url.path.removingPercentEncoding ?? url.path
                let fragment = url.fragment?.trimmingCharacters(in: .whitespacesAndNewlines)
                Haptics.light()
                inspectedFileLink = InspectedFileLink(
                    path: path.isEmpty ? url.absoluteString : path,
                    lineFragment: (fragment?.isEmpty == false) ? fragment : nil
                )
                return .handled
            }
            return .systemAction
        })
        .sheet(item: $lightboxArtifact) { artifact in
            ImageLightboxSheet(artifact: artifact, store: store)
        }
        .sheet(item: $inspectedFileLink) { fileLink in
            FileLinkInspectorSheet(fileLink: fileLink)
        }
    }

    @ViewBuilder
    private func renderBlocks(_ blocks: [MarkdownBlock], inQuote: Bool) -> some View {
        ForEach(blocks) { block in
            switch block.kind {
            case .heading(let level, let content):
                headingView(level: level, text: content)

            case .paragraph(let content):
                let style: InlineTypographySpec = inQuote
                    ? .quote(density: density)
                    : .body(density: density)
                MarkdownInlineRenderer.render(content, style: style)
                    .foregroundStyle(inQuote ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                    .lineSpacing(inQuote ? 3 : (density == .regular ? 5 : 3))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)

            case .list(let items):
                VStack(alignment: .leading, spacing: density == .regular ? 6 : 4) {
                    ForEach(items) { item in
                        listItemView(item, inQuote: inQuote)
                    }
                }

            case .blockquote, .blockquoteBlocks:
                if let childBlocks = block.kind.resolvedBlockquoteBlocks {
                    blockquoteView(blocks: childBlocks)
                }

            case .thematicBreak:
                Divider()
                    .overlay(NousTheme.strongHairline)
                    .padding(.vertical, 4)

            case .table(let headers, let alignments, let rows):
                MarkdownTableCard(headers: headers, alignments: alignments, rows: rows)

            case .codeBlock(let language, let code):
                SyntaxCodeBlockCard(language: language, code: code)

            case .details(let summary, let innerBlocks):
                MarkdownDetailsDisclosure(summary: summary) {
                    renderNestedBlocks(innerBlocks, inQuote: false)
                }

            case .outboundDraft(let draft):
                OutboundDraftCard(draft: draft)
            }
        }
    }

    @ViewBuilder
    private func headingView(level: Int, text: String) -> some View {
        let style = InlineTypographySpec.heading(level: level, density: density)
        let topPad: CGFloat = switch level {
        case 1: density == .regular ? 10 : 6
        case 2: density == .regular ? 9 : 5
        case 3: density == .regular ? 6 : 4
        default: 3
        }
        let bottomPad: CGFloat = level <= 2 ? 2 : 0

        VStack(alignment: .leading, spacing: 5) {
            MarkdownInlineRenderer.render(text, style: style)
                .foregroundStyle(level == 6 ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            if level == 2 {
                Divider()
                    .overlay(NousTheme.hairline)
            }
        }
        .padding(.top, topPad)
        .padding(.bottom, bottomPad)
    }

    private func renderNestedBlocks(_ nested: [MarkdownBlock], inQuote: Bool) -> AnyView {
        AnyView(
            VStack(alignment: .leading, spacing: inQuote ? 6 : 8) {
                renderBlocks(nested, inQuote: inQuote)
            }
        )
    }

    private func blockquoteView(blocks: [MarkdownBlock]) -> some View {
        HStack(alignment: .top, spacing: 10) {
            RoundedRectangle(cornerRadius: 2)
                .fill(NousTheme.accent.opacity(0.65))
                .frame(width: 3)
            renderNestedBlocks(blocks, inQuote: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 7)
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func listItemView(_ item: MarkdownListItem, inQuote: Bool) -> some View {
        let isCompleted = (item.isChecked == true)
        let style: InlineTypographySpec = inQuote ? .quote(density: density) : .body(density: density)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let checked = item.isChecked {
                    Image(systemName: checked ? "checkmark.square.fill" : "square")
                        .font(.subheadline)
                        .foregroundStyle(checked ? NousTheme.ok.opacity(0.85) : NousTheme.inkTertiary)
                        .frame(width: 18, alignment: .leading)
                } else {
                    Text(item.marker)
                        .font(
                            item.isOrdered
                                ? .subheadline.monospacedDigit().weight(.medium)
                                : (density == .regular ? .body.weight(.semibold) : .subheadline.weight(.semibold))
                        )
                        .foregroundStyle(NousTheme.accent)
                        .frame(minWidth: item.isOrdered ? 20 : 12, alignment: .leading)
                }
                MarkdownInlineRenderer.render(item.text, style: style, muted: isCompleted)
                    .foregroundStyle(
                        isCompleted
                            ? NousTheme.inkMuted
                            : (inQuote ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                    )
                    .strikethrough(isCompleted, color: NousTheme.inkMuted.opacity(0.65))
                    .lineSpacing(density == .regular ? 4 : 2.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            if !item.nestedBlocks.isEmpty {
                renderNestedBlocks(item.nestedBlocks, inQuote: inQuote)
                    .padding(.leading, 20)
            }
        }
        .padding(.leading, CGFloat(item.indentLevel) * 14)
    }
}

// MARK: - Inline Markdown Renderer (Scaled Code Font, Bold/Italic Code Traits, Autolink, <mark>, Soft Wraps)

private struct InlineTypographySpec {
    let baseFont: Font
    let basePointSize: CGFloat
    let baseWeight: Font.Weight

    var codePointSize: CGFloat {
        max(10, round(basePointSize * 0.85 * 2) / 2)
    }

    func codeFont(bold: Bool, italic: Bool) -> Font {
        var font = Font.system(
            size: codePointSize,
            weight: bold ? .bold : (baseWeight == .bold ? .semibold : .regular),
            design: .monospaced
        )
        if italic {
            font = font.italic()
        }
        return font
    }

    static func body(density: MarkdownDensity) -> InlineTypographySpec {
        switch density {
        case .regular:
            return InlineTypographySpec(baseFont: .body, basePointSize: 16, baseWeight: .regular)
        case .compact:
            return InlineTypographySpec(baseFont: .subheadline, basePointSize: 14.5, baseWeight: .regular)
        }
    }

    static func quote(density: MarkdownDensity) -> InlineTypographySpec {
        switch density {
        case .regular:
            return InlineTypographySpec(baseFont: .subheadline, basePointSize: 14.5, baseWeight: .regular)
        case .compact:
            return InlineTypographySpec(baseFont: .footnote, basePointSize: 13, baseWeight: .regular)
        }
    }

    static func tableHeader() -> InlineTypographySpec {
        InlineTypographySpec(baseFont: .caption.weight(.semibold), basePointSize: 12.5, baseWeight: .semibold)
    }

    static func tableCell() -> InlineTypographySpec {
        InlineTypographySpec(baseFont: .caption, basePointSize: 12.5, baseWeight: .regular)
    }

    static func heading(level: Int, density: MarkdownDensity) -> InlineTypographySpec {
        let compactDelta: CGFloat = density == .compact ? -2 : 0
        switch level {
        case 1:
            return InlineTypographySpec(
                baseFont: density == .regular ? .title2.weight(.bold) : .title3.weight(.bold),
                basePointSize: 22 + compactDelta,
                baseWeight: .bold
            )
        case 2:
            return InlineTypographySpec(
                baseFont: density == .regular ? .title3.weight(.semibold) : .headline.weight(.semibold),
                basePointSize: 19 + compactDelta,
                baseWeight: .semibold
            )
        case 3:
            return InlineTypographySpec(
                baseFont: .headline.weight(.semibold),
                basePointSize: 17 + compactDelta,
                baseWeight: .semibold
            )
        case 4:
            return InlineTypographySpec(
                baseFont: .subheadline.weight(.semibold),
                basePointSize: 15 + compactDelta,
                baseWeight: .semibold
            )
        case 5:
            return InlineTypographySpec(
                baseFont: .footnote.weight(.semibold),
                basePointSize: 13.5 + compactDelta,
                baseWeight: .semibold
            )
        default:
            return InlineTypographySpec(
                baseFont: .caption.weight(.semibold),
                basePointSize: 12.5 + compactDelta,
                baseWeight: .semibold
            )
        }
    }
}

private enum MarkdownInlineRenderer {
    /// Stronger Light Mode inline-code pill contrast so pills stay clearly legible on pure white surfaces.
    private static let inlineCodeBg = NousTheme.adaptive(
        light: 0xE5E7EB,
        dark: 0x262A34,
        lightAlpha: 0.78,
        darkAlpha: 0.92
    )
    private static let markHighlightBg = NousTheme.adaptive(
        light: 0xFEF08A,
        dark: 0xCA8A04,
        lightAlpha: 0.75,
        darkAlpha: 0.36
    )

    private static let linkDetector: NSDataDetector? = try? NSDataDetector(
        types: NSTextCheckingResult.CheckingType.link.rawValue
    )

    static func render(
        _ raw: String,
        style: InlineTypographySpec,
        muted: Bool = false
    ) -> Text {
        let segments = splitMarkSegments(raw)
        var combined = AttributedString()
        for seg in segments {
            var part = renderMarkdownChunk(seg.text, style: style, muted: muted)
            if seg.isMarked {
                part.backgroundColor = markHighlightBg
            }
            combined.append(part)
        }
        return Text(combined)
    }

    private static func renderMarkdownChunk(
        _ raw: String,
        style: InlineTypographySpec,
        muted: Bool
    ) -> AttributedString {
        guard !raw.isEmpty else { return AttributedString() }
        let prepared = insertSoftWrapOpportunities(in: raw)
        var attributed: AttributedString
        if let parsed = try? AttributedString(
            markdown: prepared,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            attributed = parsed
        } else {
            attributed = AttributedString(prepared)
        }

        // Apply baseFont across runs that don't have a specific font override, and preserve
        // bold/italic traits on inline code runs (`**`code`**`, `*`code`*`).
        for run in attributed.runs {
            let intent = run.inlinePresentationIntent
            let isCode = intent?.contains(.code) == true
            let isBold = intent?.contains(.stronglyEmphasized) == true
            let isItalic = intent?.contains(.emphasized) == true

            if isCode {
                attributed[run.range].font = style.codeFont(bold: isBold, italic: isItalic)
                attributed[run.range].backgroundColor = muted
                    ? inlineCodeBg.opacity(0.55)
                    : inlineCodeBg
                if muted {
                    attributed[run.range].foregroundColor = NousTheme.inkMuted
                }
            } else {
                var runFont = style.baseFont
                if isBold { runFont = runFont.bold() }
                if isItalic { runFont = runFont.italic() }
                attributed[run.range].font = runFont
                if run.link != nil {
                    attributed[run.range].foregroundColor = NousTheme.accent
                } else if muted {
                    attributed[run.range].foregroundColor = NousTheme.inkMuted
                }
            }
        }

        autolinkBareHttpUrls(in: &attributed)
        return attributed
    }

    /// Detects bare `http://` and `https://` URLs in non-code, non-link runs using cached `NSDataDetector`.
    private static func autolinkBareHttpUrls(in attributed: inout AttributedString) {
        guard let detector = linkDetector else { return }

        struct PendingLink {
            let range: Range<AttributedString.Index>
            let url: URL
        }
        var pending: [PendingLink] = []

        for run in attributed.runs {
            if run.link != nil { continue }
            if let intent = run.inlinePresentationIntent, intent.contains(.code) { continue }

            let slice = String(attributed[run.range].characters)
            guard slice.contains("http://") || slice.contains("https://") else { continue }

            // Strip zero-width break spaces when feeding URL detector so URLs resolve accurately
            let cleanForDetection = slice.replacingOccurrences(of: "\u{200B}", with: "")
            let nsClean = cleanForDetection as NSString
            let matches = detector.matches(in: cleanForDetection, range: NSRange(location: 0, length: nsClean.length))
            guard !matches.isEmpty else { continue }

            // Map non-ZWSP character offsets back to indices in `slice`
            var cleanToSliceIndex: [String.Index] = []
            var cursor = slice.startIndex
            while cursor < slice.endIndex {
                if slice[cursor] != "\u{200B}" {
                    cleanToSliceIndex.append(cursor)
                }
                cursor = slice.index(after: cursor)
            }
            cleanToSliceIndex.append(slice.endIndex)

            for m in matches {
                guard let url = m.url,
                      let scheme = url.scheme?.lowercased(),
                      scheme == "http" || scheme == "https",
                      let cleanSwiftRange = Range(m.range, in: cleanForDetection) else {
                    continue
                }
                let lowerOffset = cleanForDetection.distance(from: cleanForDetection.startIndex, to: cleanSwiftRange.lowerBound)
                let upperOffset = cleanForDetection.distance(from: cleanForDetection.startIndex, to: cleanSwiftRange.upperBound)
                guard lowerOffset >= 0, upperOffset < cleanToSliceIndex.count, lowerOffset < upperOffset else {
                    continue
                }
                let sliceStart = cleanToSliceIndex[lowerOffset]
                let sliceEnd = cleanToSliceIndex[upperOffset]
                let attrStartOffset = slice.distance(from: slice.startIndex, to: sliceStart)
                let attrEndOffset = slice.distance(from: slice.startIndex, to: sliceEnd)
                let attrStart = attributed.characters.index(run.range.lowerBound, offsetBy: attrStartOffset)
                let attrEnd = attributed.characters.index(run.range.lowerBound, offsetBy: attrEndOffset)
                if attrStart < attrEnd {
                    pending.append(PendingLink(range: attrStart..<attrEnd, url: url))
                }
            }
        }

        for item in pending {
            attributed[item.range].link = item.url
            attributed[item.range].foregroundColor = NousTheme.accent
        }
    }

    /// Inserts `\u{200B}` soft break opportunities after `/`, `_`, `?`, `&`, `=` inside long
    /// unbreakable URLs/paths (>28 chars), leaving markdown link destinations `(...url...)` intact.
    private static func insertSoftWrapOpportunities(in raw: String) -> String {
        guard raw.count > 28 else { return raw }
        let breakChars: Set<Character> = ["/", "_", "?", "&", "="]
        var output = ""
        let chars = Array(raw)
        let count = chars.count
        var i = 0

        while i < count {
            // Preserve markdown link URL targets `](...)` verbatim so URL parsing never sees \u{200B}
            if chars[i] == "]" && i + 1 < count && chars[i + 1] == "(" {
                output.append("](")
                i += 2
                var parenDepth = 1
                while i < count && parenDepth > 0 {
                    if chars[i] == "(" { parenDepth += 1 }
                    else if chars[i] == ")" { parenDepth -= 1 }
                    output.append(chars[i])
                    i += 1
                }
                continue
            }

            if chars[i].isWhitespace {
                output.append(chars[i])
                i += 1
                continue
            }

            // Collect contiguous non-whitespace token
            let start = i
            while i < count && !chars[i].isWhitespace {
                if chars[i] == "]" && i + 1 < count && chars[i + 1] == "(" {
                    break
                }
                i += 1
            }
            let tokenLen = i - start
            if tokenLen > 28 {
                let tokenChars = chars[start..<i]
                let hasBreakableSep = tokenChars.contains(where: { breakChars.contains($0) })
                if hasBreakableSep {
                    for (offset, ch) in tokenChars.enumerated() {
                        output.append(ch)
                        if breakChars.contains(ch) && offset < tokenLen - 1 {
                            output.append("\u{200B}")
                        }
                    }
                } else {
                    output.append(contentsOf: tokenChars)
                }
            } else {
                output.append(contentsOf: chars[start..<i])
            }
        }
        return output
    }

    private struct MarkSegment {
        let text: String
        let isMarked: Bool
    }

    private static func splitMarkSegments(_ raw: String) -> [MarkSegment] {
        guard raw.range(of: "<mark>", options: .caseInsensitive) != nil else {
            return [MarkSegment(text: raw, isMarked: false)]
        }
        var segments: [MarkSegment] = []
        var cursor = raw.startIndex
        var isMarked = false

        while cursor < raw.endIndex {
            let openRange = raw.range(of: "<mark>", options: .caseInsensitive, range: cursor..<raw.endIndex)
            let closeRange = raw.range(of: "</mark>", options: .caseInsensitive, range: cursor..<raw.endIndex)

            let nextTag: (range: Range<String.Index>, nextMarked: Bool)?
            switch (openRange, closeRange) {
            case let (o?, c?):
                nextTag = o.lowerBound <= c.lowerBound ? (o, true) : (c, false)
            case let (o?, nil):
                nextTag = (o, true)
            case let (nil, c?):
                nextTag = (c, false)
            case (nil, nil):
                nextTag = nil
            }

            if let tag = nextTag {
                if cursor < tag.range.lowerBound {
                    segments.append(MarkSegment(text: String(raw[cursor..<tag.range.lowerBound]), isMarked: isMarked))
                }
                isMarked = tag.nextMarked
                cursor = tag.range.upperBound
            } else {
                segments.append(MarkSegment(text: String(raw[cursor..<raw.endIndex]), isMarked: isMarked))
                break
            }
        }
        return segments.isEmpty ? [MarkSegment(text: raw, isMarked: false)] : segments
    }
}

// MARK: - Interactive file:// Link Inspector Sheet

private struct FileLinkInspectorSheet: View {
    let fileLink: InspectedFileLink
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false

    private var fileName: String {
        URL(fileURLWithPath: fileLink.path).lastPathComponent
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    Image(systemName: "doc.text.fill")
                        .font(.title3)
                        .foregroundStyle(NousTheme.accent)
                        .frame(width: 36, height: 36)
                        .background(NousTheme.accentSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                    VStack(alignment: .leading, spacing: 2) {
                        Text(fileName)
                            .font(.headline)
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                        if let line = fileLink.lineFragment {
                            Text("#\(line)")
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                        }
                    }
                    Spacer()
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(L10n.t("File Path", "文件路径"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)

                    Text(fileLink.copyText)
                        .font(.caption.monospaced())
                        .foregroundStyle(NousTheme.inkPrimary)
                        .textSelection(.enabled)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(NousTheme.hairline, lineWidth: 1)
                        )
                }

                Button {
                    Haptics.success()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = fileLink.copyText
                    #endif
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied = false }
                } label: {
                    Label(
                        copied ? L10n.t("Path Copied", "路径已复制") : L10n.t("Copy Path", "复制路径"),
                        systemImage: copied ? "checkmark" : "doc.on.doc"
                    )
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.primaryButtonFg)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 11)
                    .background(
                        copied ? NousTheme.okButtonBg : NousTheme.primaryButtonBg,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                }
                .buttonStyle(.plain)

                Spacer()
            }
            .padding(16)
            .navigationTitle(L10n.t("Referenced File", "引用文件"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                }
            }
        }
        .presentationDetents([.height(270), .medium])
    }
}

// MARK: - Details Disclosure & Outbound Draft Cards

private struct MarkdownDetailsDisclosure<Content: View>: View {
    let summary: String
    @ViewBuilder let content: () -> Content
    @State private var isExpanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            content()
                .padding(.top, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            Text(summary)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(NousTheme.inkPrimary)
                .multilineTextAlignment(.leading)
        }
        .tint(NousTheme.accent)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
    }
}

private struct OutboundDraftCard: View {
    let draft: OutboundDraftCardData
    @State private var copied = false

    private var copyBody: String {
        var parts: [String] = []
        if let subject = draft.subject { parts.append(subject) }
        if let body = draft.body { parts.append(body) }
        return parts.isEmpty ? draft.rawJson : parts.joined(separator: "\n\n")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "paperplane.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                Text(L10n.t("Outbound Draft", "外发草稿"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                if let channel = draft.channel, !channel.isEmpty {
                    Text(channel)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(NousTheme.accentSoft, in: Capsule())
                }
                if let status = draft.status, !status.isEmpty {
                    Text(status)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(NousTheme.surfaceSubtle, in: Capsule())
                }
                Spacer()
                Button {
                    Haptics.light()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = copyBody
                    #endif
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                } label: {
                    Label(
                        copied ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"),
                        systemImage: copied ? "checkmark" : "doc.on.doc"
                    )
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(copied ? NousTheme.ok : NousTheme.inkSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            if let recipient = draft.recipient, !recipient.isEmpty {
                HStack(spacing: 5) {
                    Text(L10n.t("To:", "发送给："))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(recipient)
                        .font(.caption.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                }
            }

            if let subject = draft.subject, !subject.isEmpty {
                Text(subject)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .textSelection(.enabled)
            }

            if let body = draft.body, !body.isEmpty {
                Text(body)
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.accent.opacity(0.28))
    }
}

// MARK: - Horizontally Scrollable Markdown Table Card

private struct MarkdownTableCard: View {
    let headers: [String]
    let alignments: [MarkdownTableAlignment]
    let rows: [[String]]

    @State private var copied = false

    private var markdownCopyText: String {
        var lines: [String] = []
        lines.append("| " + headers.joined(separator: " | ") + " |")
        lines.append("| " + headers.map { _ in "---" }.joined(separator: " | ") + " |")
        for row in rows {
            lines.append("| " + row.joined(separator: " | ") + " |")
        }
        return lines.joined(separator: "\n")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Label(
                    L10n.t("\(headers.count) cols · \(rows.count) rows", "\(headers.count) 列 · \(rows.count) 行"),
                    systemImage: "tablecells"
                )
                .font(.caption2.weight(.medium))
                .foregroundStyle(NousTheme.inkSecondary)
                Spacer()
                Button {
                    Haptics.light()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = markdownCopyText
                    #endif
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                } label: {
                    Label(
                        copied ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"),
                        systemImage: copied ? "checkmark" : "doc.on.doc"
                    )
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(copied ? NousTheme.ok : NousTheme.inkSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(NousTheme.codeHeaderBackground)

            ScrollView(.horizontal, showsIndicators: true) {
                Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                    GridRow {
                        ForEach(Array(headers.enumerated()), id: \.offset) { colIdx, title in
                            MarkdownInlineRenderer.render(title, style: .tableHeader())
                                .foregroundStyle(NousTheme.inkPrimary)
                                .multilineTextAlignment(textAlignment(for: colIdx))
                                .frame(minWidth: 84, maxWidth: 230, alignment: frameAlignment(for: colIdx))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                                .textSelection(.enabled)
                        }
                    }
                    .background(NousTheme.surfaceElevated)

                    ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                        Divider().overlay(NousTheme.hairline)
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { colIdx, cell in
                                MarkdownInlineRenderer.render(cell, style: .tableCell())
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .multilineTextAlignment(textAlignment(for: colIdx))
                                    .frame(minWidth: 84, maxWidth: 230, alignment: frameAlignment(for: colIdx))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 7)
                                    .textSelection(.enabled)
                            }
                        }
                        .background(rowIdx % 2 == 1 ? NousTheme.surface.opacity(0.65) : NousTheme.cardBackground)
                    }
                }
                .padding(.trailing, 14)
            }
            .overlay(alignment: .trailing) {
                LinearGradient(
                    colors: [NousTheme.cardBackground.opacity(0), NousTheme.cardBackground.opacity(0.9)],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .frame(width: 20)
                .allowsHitTesting(false)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )
    }

    private func frameAlignment(for col: Int) -> Alignment {
        guard col < alignments.count else { return .leading }
        switch alignments[col] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func textAlignment(for col: Int) -> TextAlignment {
        guard col < alignments.count else { return .leading }
        switch alignments[col] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }
}

// MARK: - Syntax-Highlighted Fenced Code Block Card (Cached, Diff Tints, Auto-Collapse > 24 Lines)

private struct SyntaxCodeBlockCard: View {
    private static let collapseLineThreshold = 24
    private static let collapsedPreviewLines = 18

    let language: String
    let code: String

    @State private var wrapLines = false
    @State private var copied = false
    @State private var isExpanded = false

    private var allLines: [String] {
        code.components(separatedBy: "\n")
    }

    private var isCollapsible: Bool {
        allLines.count > Self.collapseLineThreshold
    }

    private var visibleCode: String {
        guard isCollapsible && !isExpanded else { return code }
        return allLines.prefix(Self.collapsedPreviewLines).joined(separator: "\n")
    }

    private var isDiff: Bool {
        CodeSyntaxTokenizer.isDiffLanguage(language)
    }

    private var highlightedCode: AttributedString {
        CodeHighlightCache.highlighted(code: visibleCode, language: language)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(language.isEmpty ? "code" : language.lowercased())
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(NousTheme.cardBackground.opacity(0.85), in: Capsule())

                if isCollapsible {
                    Text(L10n.t("\(allLines.count) lines", "\(allLines.count) 行"))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkTertiary)
                }

                Spacer()

                Button {
                    Haptics.selection()
                    wrapLines.toggle()
                } label: {
                    Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(wrapLines ? NousTheme.accent : NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 5)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("Toggle line wrap", "切换自动换行"))

                Button {
                    Haptics.light()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = code
                    #endif
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                } label: {
                    Label(
                        copied ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"),
                        systemImage: copied ? "checkmark" : "doc.on.doc"
                    )
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(copied ? NousTheme.ok : NousTheme.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 5)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(NousTheme.codeHeaderBackground)

            if isDiff {
                diffBodyView
            } else if wrapLines {
                Text(highlightedCode)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 11)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(highlightedCode)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: true, vertical: true)
                        .padding(.leading, 12)
                        .padding(.trailing, 22)
                        .padding(.vertical, 11)
                }
                .overlay(alignment: .trailing) {
                    LinearGradient(
                        colors: [NousTheme.codeBackground.opacity(0), NousTheme.codeBackground.opacity(0.92)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    .frame(width: 22)
                    .allowsHitTesting(false)
                }
            }

            if isCollapsible {
                Divider().overlay(NousTheme.hairline)
                Button {
                    Haptics.selection()
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                        Text(
                            isExpanded
                                ? L10n.t("Collapse code", "收起代码")
                                : L10n.t(
                                    "Expand \(allLines.count - Self.collapsedPreviewLines) more lines",
                                    "展开剩余 \(allLines.count - Self.collapsedPreviewLines) 行"
                                )
                        )
                        .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(NousTheme.accent)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 7)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .background(NousTheme.codeHeaderBackground.opacity(0.65))
            }
        }
        .background(NousTheme.codeBackground)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )
    }

    @ViewBuilder
    private var diffBodyView: some View {
        let lines = visibleCode.components(separatedBy: "\n")
        let content = VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                let style = diffLineStyle(for: line)
                Text(line.isEmpty ? " " : line)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(style.foreground)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: !wrapLines, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 2)
                    .background(style.background)
            }
        }
        .padding(.vertical, 8)

        if wrapLines {
            content
        } else {
            ScrollView(.horizontal, showsIndicators: true) {
                content
                    .padding(.trailing, 18)
            }
            .overlay(alignment: .trailing) {
                LinearGradient(
                    colors: [NousTheme.codeBackground.opacity(0), NousTheme.codeBackground.opacity(0.92)],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .frame(width: 22)
                .allowsHitTesting(false)
            }
        }
    }

    private func diffLineStyle(for line: String) -> (foreground: Color, background: Color) {
        if line.hasPrefix("@@") {
            return (NousTheme.accent, NousTheme.accent.opacity(0.11))
        }
        if line.hasPrefix("+++") || line.hasPrefix("---") || line.hasPrefix("diff ") || line.hasPrefix("index ") {
            return (NousTheme.syntaxComment, Color.clear)
        }
        if line.hasPrefix("+") {
            return (NousTheme.ok, NousTheme.ok.opacity(0.12))
        }
        if line.hasPrefix("-") {
            return (NousTheme.danger, NousTheme.danger.opacity(0.12))
        }
        return (NousTheme.inkPrimary, Color.clear)
    }
}

// MARK: - Relay-Safe HubAuthenticatedImage (Off-MainActor ImageIO Downsampling) & Lightbox

#if canImport(UIKit)
private enum ImageDownsampler {
    nonisolated static func downsample(data: Data, maxPixelSize: Int) -> UIImage? {
        guard maxPixelSize > 0 else { return UIImage(data: data) }
        let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
            return UIImage(data: data)
        }
        let thumbOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary) else {
            return UIImage(data: data)
        }
        return UIImage(cgImage: cgImage)
    }
}
#endif

struct ArtifactThumbnailStrip: View {
    let artifacts: [ArtifactRef]
    var store: MultiHubStore?
    let onTap: (ArtifactRef) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(artifacts) { artifact in
                    HubAuthenticatedImage(artifact: artifact, store: store, maxThumbnailPixelSize: 336)
                        .frame(width: 112, height: 112)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(NousTheme.hairline, lineWidth: 1)
                        )
                        .onTapGesture {
                            Haptics.light()
                            onTap(artifact)
                        }
                }
            }
        }
    }
}

/// Fetches image artifacts via `HubTransport` (with in-memory `NSCache` in `MultiHubStore`),
/// downsampling thumbnails off `@MainActor` with `ImageIO` (`CGImageSourceCreateThumbnailAtIndex`)
/// so high-resolution screenshots/photos never blow up iOS memory budgets.
struct HubAuthenticatedImage: View {
    let artifact: ArtifactRef
    var store: MultiHubStore?
    var contentMode: ContentMode = .fill
    var maxThumbnailPixelSize: Int = 336

    #if canImport(UIKit)
    @State private var loadedImage: UIImage? = nil
    #endif
    @State private var failed = false

    var body: some View {
        Group {
            #if canImport(UIKit)
            if let uiImage = loadedImage {
                Image(uiImage: uiImage)
                    .resizable()
                    .aspectRatio(contentMode: contentMode)
            } else if failed {
                placeholder(systemImage: "photo.badge.exclamationmark")
            } else {
                ZStack {
                    NousTheme.surfaceSubtle
                    ProgressView()
                }
            }
            #else
            placeholder(systemImage: "photo")
            #endif
        }
        .task(id: artifact.artifactId) {
            await loadBytes()
        }
    }

    private func placeholder(systemImage: String) -> some View {
        ZStack {
            NousTheme.surfaceSubtle
            Image(systemName: systemImage)
                .foregroundStyle(NousTheme.inkTertiary)
        }
    }

    private func loadBytes() async {
        #if canImport(UIKit)
        var rawData: Data? = nil
        if let store {
            rawData = try? await store.fetchArtifactData(
                artifactId: artifact.artifactId,
                downloadUrl: artifact.downloadUrl
            )
        }
        if rawData == nil, let rawUrl = artifact.downloadUrl, let url = URL(string: rawUrl) {
            rawData = try? await URLSession.shared.data(from: url).0
        }
        guard let data = rawData else {
            failed = true
            return
        }
        let maxPx = maxThumbnailPixelSize
        let decoded = await Task.detached(priority: .userInitiated) {
            ImageDownsampler.downsample(data: data, maxPixelSize: maxPx)
        }.value
        if let decoded {
            loadedImage = decoded
        } else {
            failed = true
        }
        #endif
    }
}

struct ImageLightboxSheet: View {
    let artifact: ArtifactRef
    var store: MultiHubStore?
    @Environment(\.dismiss) private var dismiss

    @State private var committedScale: CGFloat = 1.0
    @State private var liveMagnification: CGFloat = 1.0
    @State private var committedOffset: CGSize = .zero
    @State private var liveDrag: CGSize = .zero
    @State private var isLoading = true
    @State private var loadFailed = false
    @State private var reloadToken = 0
    #if canImport(UIKit)
    @State private var uiImage: UIImage? = nil
    #endif

    private var effectiveScale: CGFloat {
        min(5.0, max(1.0, committedScale * liveMagnification))
    }

    private var effectiveOffset: CGSize {
        CGSize(
            width: committedOffset.width + liveDrag.width,
            height: committedOffset.height + liveDrag.height
        )
    }

    private var panGesture: some Gesture {
        DragGesture()
            .onChanged { value in
                liveDrag = value.translation
            }
            .onEnded { value in
                committedOffset = CGSize(
                    width: committedOffset.width + value.translation.width,
                    height: committedOffset.height + value.translation.height
                )
                liveDrag = .zero
            }
    }

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                #if canImport(UIKit)
                if let uiImage {
                    Image(uiImage: uiImage)
                        .resizable()
                        .scaledToFit()
                        .scaleEffect(effectiveScale)
                        .offset(effectiveScale > 1.01 ? effectiveOffset : .zero)
                        .gesture(
                            MagnifyGesture()
                                .onChanged { value in
                                    liveMagnification = value.magnification
                                }
                                .onEnded { value in
                                    committedScale = min(5.0, max(1.0, committedScale * value.magnification))
                                    liveMagnification = 1.0
                                    if committedScale <= 1.02 {
                                        withAnimation(.spring(response: 0.25)) {
                                            committedScale = 1.0
                                            committedOffset = .zero
                                        }
                                    }
                                }
                        )
                        // Only attach pan gesture when zoomed in (> 1.01x) so native swipe-down-to-dismiss works at 1x!
                        .gesture(panGesture, including: committedScale > 1.01 ? .all : .none)
                        .onTapGesture(count: 2) {
                            Haptics.light()
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                                if committedScale > 1.2 {
                                    committedScale = 1.0
                                    committedOffset = .zero
                                } else {
                                    committedScale = 2.5
                                }
                            }
                        }
                } else if loadFailed {
                    VStack(spacing: 12) {
                        Image(systemName: "photo.badge.exclamationmark")
                            .font(.largeTitle)
                            .foregroundStyle(.white.opacity(0.75))
                        Text(L10n.t("Unable to load image", "无法加载图片"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.white.opacity(0.9))
                        Button {
                            Haptics.light()
                            loadFailed = false
                            isLoading = true
                            reloadToken += 1
                        } label: {
                            Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 8)
                                .background(Color.white.opacity(0.18), in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                } else if isLoading {
                    ProgressView().tint(.white)
                }
                #else
                ProgressView().tint(.white)
                #endif
            }
            .navigationTitle(artifact.filename ?? L10n.t("Image", "图片"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.black.opacity(0.65), for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    #if canImport(UIKit)
                    if let uiImage {
                        ShareLink(
                            item: Image(uiImage: uiImage),
                            preview: SharePreview(artifact.filename ?? "Nous Image", image: Image(uiImage: uiImage))
                        ) {
                            Image(systemName: "square.and.arrow.up")
                                .foregroundStyle(.white)
                        }
                    }
                    #endif
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                        .foregroundStyle(.white)
                }
            }
            .task(id: reloadToken) {
                await loadFullImage()
            }
        }
    }

    private func loadFullImage() async {
        #if canImport(UIKit)
        isLoading = true
        loadFailed = false
        var rawData: Data? = nil
        if let store {
            rawData = try? await store.fetchArtifactData(
                artifactId: artifact.artifactId,
                downloadUrl: artifact.downloadUrl
            )
        }
        if rawData == nil, let rawUrl = artifact.downloadUrl, let url = URL(string: rawUrl) {
            rawData = try? await URLSession.shared.data(from: url).0
        }
        guard let data = rawData else {
            isLoading = false
            loadFailed = true
            return
        }
        // Cap full-screen lightbox decode at 2400px off MainActor so 48MP photos stay smooth & memory-safe
        let decoded = await Task.detached(priority: .userInitiated) {
            ImageDownsampler.downsample(data: data, maxPixelSize: 2400)
        }.value
        isLoading = false
        if let decoded {
            uiImage = decoded
        } else {
            loadFailed = true
        }
        #endif
    }
}
