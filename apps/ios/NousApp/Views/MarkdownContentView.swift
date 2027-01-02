import ImageIO
import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Density, Environment & Caches

enum MarkdownDensity: Sendable, Equatable {
    case regular
    case compact
    case document
}

private struct NousFilePreviewContextKey: EnvironmentKey {
    static let defaultValue: FilePreviewTarget? = nil
}

private struct NousOpenFilePreviewKey: EnvironmentKey {
    static let defaultValue: (@MainActor @Sendable (ClickableFileRef) -> Void)? = nil
}

private struct NousOnAsyncContentHeightChangeKey: EnvironmentKey {
    static let defaultValue: (@MainActor () -> Void)? = nil
}

extension EnvironmentValues {
    var nousFilePreviewContext: FilePreviewTarget? {
        get { self[NousFilePreviewContextKey.self] }
        set { self[NousFilePreviewContextKey.self] = newValue }
    }

    var nousOpenFilePreview: (@MainActor @Sendable (ClickableFileRef) -> Void)? {
        get { self[NousOpenFilePreviewKey.self] }
        set { self[NousOpenFilePreviewKey.self] = newValue }
    }

    var nousOnAsyncContentHeightChange: (@MainActor () -> Void)? {
        get { self[NousOnAsyncContentHeightChangeKey.self] }
        set { self[NousOnAsyncContentHeightChangeKey.self] = newValue }
    }
}

private final class ParsedMarkdownBlocksBox: NSObject {
    let blocks: [MarkdownBlock]
    init(_ blocks: [MarkdownBlock]) {
        self.blocks = blocks
    }
}

enum MarkdownBlockCache {
    @MainActor private static let cache: NSCache<NSString, ParsedMarkdownBlocksBox> = {
        let c = NSCache<NSString, ParsedMarkdownBlocksBox>()
        c.countLimit = 96
        c.totalCostLimit = 3 * 1024 * 1024
        return c
    }()

    @MainActor static func blocks(for text: String, bypassCache: Bool) -> [MarkdownBlock] {
        guard !text.isEmpty else { return [] }
        if bypassCache {
            // Bounded block-prefix memoization: completed prefix blocks are never re-parsed from byte 0
            return StreamingMarkdownBlockCache.shared.blocks(for: text)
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

private final class HighlightedCodeLinesBox: NSObject {
    let lines: [AttributedString]
    init(_ lines: [AttributedString]) {
        self.lines = lines
    }
}

enum CodeHighlightCache {
    @MainActor private static let cache: NSCache<NSString, HighlightedCodeBox> = {
        let c = NSCache<NSString, HighlightedCodeBox>()
        c.countLimit = 256
        c.totalCostLimit = 5 * 1024 * 1024
        return c
    }()

    @MainActor private static let linesCache: NSCache<NSString, HighlightedCodeLinesBox> = {
        let c = NSCache<NSString, HighlightedCodeLinesBox>()
        c.countLimit = 24
        c.totalCostLimit = 8 * 1024 * 1024
        return c
    }()

    private static func attributedString(from tokens: [CodeToken], font: Font) -> AttributedString {
        guard !tokens.isEmpty else {
            var space = AttributedString(" ")
            space.font = font
            return space
        }
        var result = AttributedString()
        for token in tokens {
            var part = AttributedString(token.text)
            part.font = font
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
        return result
    }

    @MainActor private static func scaledMonospacedFont(basePointSize: CGFloat?) -> Font {
        guard let basePointSize else {
            return .system(.caption, design: .monospaced)
        }
        #if canImport(UIKit)
        let scaled = UIFontMetrics(forTextStyle: .caption1).scaledValue(for: basePointSize)
        return .system(size: scaled, design: .monospaced)
        #else
        return .system(size: basePointSize, design: .monospaced)
        #endif
    }

    @MainActor static func highlighted(code: String, language: String, fontSize: CGFloat? = nil) -> AttributedString {
        #if canImport(UIKit)
        let effectiveSize = fontSize.map { UIFontMetrics(forTextStyle: .caption1).scaledValue(for: $0) }
        #else
        let effectiveSize = fontSize
        #endif
        let sizeKey = effectiveSize.map { String(format: "%.1f", $0) } ?? "caption"
        let key = "\(language)\u{0}\(sizeKey)\u{0}\(code)" as NSString
        if let hit = cache.object(forKey: key) {
            return hit.attributed
        }
        let font = scaledMonospacedFont(basePointSize: fontSize)
        let tokens = CodeSyntaxTokenizer.tokenize(code: code, language: language)
        let result = attributedString(from: tokens, font: font)
        cache.setObject(HighlightedCodeBox(result), forKey: key, cost: code.utf8.count)
        return result
    }

    /// Tokenizes a whole code document ONCE and returns cached per-line `AttributedString`s,
    /// preserving multi-line block comments/strings without thrashing the 256-entry snippet cache.
    @MainActor static func highlightedLines(code: String, language: String, fontSize: CGFloat? = nil) -> [AttributedString] {
        #if canImport(UIKit)
        let effectiveSize = fontSize.map { UIFontMetrics(forTextStyle: .caption1).scaledValue(for: $0) }
        #else
        let effectiveSize = fontSize
        #endif
        let sizeKey = effectiveSize.map { String(format: "%.1f", $0) } ?? "caption"
        let key = "\(language)\u{0}\(sizeKey)\u{0}\(code.utf8.count)\u{0}\(fnv1a64(code))" as NSString
        if let hit = linesCache.object(forKey: key) {
            return hit.lines
        }
        let font = scaledMonospacedFont(basePointSize: fontSize)
        let tokenizedLines = CodeSyntaxTokenizer.tokenizeLines(code: code, language: language)
        let rendered = tokenizedLines.map { attributedString(from: $0, font: font) }
        linesCache.setObject(HighlightedCodeLinesBox(rendered), forKey: key, cost: max(1024, code.utf8.count * 2))
        return rendered
    }

    nonisolated static func fnv1a64(_ text: String) -> UInt64 {
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        return hash
    }
}

private struct PresentedFilePreviewSheet: Identifiable, Equatable {
    let id = UUID()
    let ref: ClickableFileRef
    let target: FilePreviewTarget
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
    var fontScale: CGFloat = 1.0
    var highlightQuery: String = ""
    var headingAnchorPrefix: String? = nil
    var blockAnchorPrefix: String? = nil

    @Environment(\.nousFilePreviewContext) private var envFilePreviewContext
    @Environment(\.nousOpenFilePreview) private var envOpenFilePreview

    @State private var lightboxArtifact: ArtifactRef? = nil
    @State private var presentedFilePreview: PresentedFilePreviewSheet? = nil

    nonisolated static func == (lhs: MarkdownContentView, rhs: MarkdownContentView) -> Bool {
        lhs.text == rhs.text
            && lhs.artifacts == rhs.artifacts
            && lhs.density == rhs.density
            && lhs.isStreaming == rhs.isStreaming
            && lhs.fontScale == rhs.fontScale
            && lhs.highlightQuery == rhs.highlightQuery
            && lhs.headingAnchorPrefix == rhs.headingAnchorPrefix
            && lhs.blockAnchorPrefix == rhs.blockAnchorPrefix
    }

    private var blocks: [MarkdownBlock] {
        MarkdownBlockCache.blocks(for: text, bypassCache: isStreaming)
    }

    private var streamingIncompleteMermaidSource: String? {
        guard isStreaming else { return nil }
        return MermaidDiagramHelper.extractUnclosedTrailingMermaidSource(from: text)
    }

    private var streamingIncompleteSvgSource: String? {
        guard isStreaming else { return nil }
        return SvgDiagramHelper.extractUnclosedTrailingSvgSource(from: text)
    }

    private var partitionedArtifacts: PartitionedArtifacts {
        artifacts.partitioned()
    }

    private var imageArtifacts: [ArtifactRef] {
        partitionedArtifacts.images
    }

    private var videoArtifacts: [ArtifactRef] {
        partitionedArtifacts.videos
    }

    private var fileArtifacts: [ArtifactRef] {
        partitionedArtifacts.files
    }

    private var blockSpacing: CGFloat {
        switch density {
        case .document: return 14
        case .regular: return 10
        case .compact: return 7
        }
    }

    private var effectiveFilePreviewTarget: FilePreviewTarget {
        if let env = envFilePreviewContext, env.isResolvable {
            return env
        }
        if let store {
            if let sid = store.selectedSessionId,
               let sess = store.snapshot.sessions.first(where: { $0.id == sid }) {
                let projectRepo = sess.projectId.flatMap { pid in
                    store.snapshot.projects.first(where: { $0.id == pid })?.repoPath
                }
                return FilePreviewTarget(
                    sessionId: sess.id,
                    nodeId: sess.nodeId,
                    cwd: sess.worktreePath ?? projectRepo
                )
            }
            if let onlineNode = store.snapshot.nodes.first(where: { $0.status == "online" }) ?? store.snapshot.nodes.first {
                let projectRepo = store.snapshot.projects.first(where: { $0.nodeId == onlineNode.id })?.repoPath
                return FilePreviewTarget(sessionId: nil, nodeId: onlineNode.id, cwd: projectRepo)
            }
        }
        return FilePreviewTarget()
    }

    private func resolveClickableFileRef(from url: URL) -> ClickableFileRef? {
        if let decoded = ClickableFileRefParser.decodeDispatchURL(url) {
            return decoded
        }
        let scheme = url.scheme?.lowercased()
        if scheme == "file" {
            return ClickableFileRefParser.parse(url.absoluteString, allowBareKnownFiles: true, allowBareRelativeFilename: true)
        }
        if scheme == "http" || scheme == "https" || scheme == "mailto" || scheme == "tel" || scheme == "nous" {
            return nil
        }
        // Relative markdown links like `[arch.md](docs/arch.md#L20)` or `[other.md](./other.md)`
        let raw = url.absoluteString
        return ClickableFileRefParser.parse(raw, allowBareKnownFiles: true, allowBareRelativeFilename: true)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: blockSpacing) {
            renderBlocks(blocks, inQuote: false, attachTopLevelAnchors: true)

            if !imageArtifacts.isEmpty {
                ArtifactThumbnailStrip(artifacts: imageArtifacts, store: store) { tapped in
                    lightboxArtifact = tapped
                }
            }

            if !videoArtifacts.isEmpty {
                VideoAttachmentStrip(artifacts: videoArtifacts, store: store) { tapped in
                    lightboxArtifact = tapped
                }
            }

            if !fileArtifacts.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(fileArtifacts) { fileRef in
                        HStack(spacing: 6) {
                            Image(systemName: "doc.fill")
                                .font(.caption)
                                .foregroundStyle(NousTheme.accent)
                            Text(fileRef.filename ?? fileRef.artifactId)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .lineLimit(1)
                            if fileRef.byteSize > 0 {
                                Text(ByteCountFormatter.string(fromByteCount: Int64(fileRef.byteSize), countStyle: .file))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(NousTheme.inkTertiary)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(NousTheme.hairline, lineWidth: 1)
                        )
                    }
                }
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            if let ref = resolveClickableFileRef(from: url) {
                Haptics.light()
                if let envOpenFilePreview {
                    envOpenFilePreview(ref)
                } else {
                    presentedFilePreview = PresentedFilePreviewSheet(
                        ref: ref,
                        target: effectiveFilePreviewTarget
                    )
                }
                return .handled
            }
            return .systemAction
        })
        .sheet(item: $lightboxArtifact) { artifact in
            if artifact.isVideo {
                VideoLightboxSheet(artifact: artifact, store: store)
            } else {
                ImageLightboxSheet(artifact: artifact, store: store)
            }
        }
        .sheet(item: $presentedFilePreview) { request in
            FilePreviewSheetView(
                store: store,
                initialRef: request.ref,
                target: request.target
            )
        }
    }

    @ViewBuilder
    private func renderBlocks(_ blocks: [MarkdownBlock], inQuote: Bool, attachTopLevelAnchors: Bool = false) -> some View {
        ForEach(blocks) { block in
            let headingAnchor = headingAnchorId(for: block, isTopLevel: attachTopLevelAnchors)
            let blockAnchor = blockAnchorId(for: block, isTopLevel: attachTopLevelAnchors)
            if let headingAnchor, let blockAnchor {
                VStack(alignment: .leading, spacing: 0) {
                    blockView(block, inQuote: inQuote)
                        .id(headingAnchor)
                }
                .id(blockAnchor)
            } else {
                blockView(block, inQuote: inQuote)
                    .modifier(OptionalAnchorIdModifier(anchorId: headingAnchor ?? blockAnchor))
            }
        }
    }

    private func headingAnchorId(for block: MarkdownBlock, isTopLevel: Bool) -> String? {
        guard isTopLevel else { return nil }
        if case .heading = block.kind, let prefix = headingAnchorPrefix {
            return "\(prefix)\(block.id)"
        }
        return nil
    }

    private func blockAnchorId(for block: MarkdownBlock, isTopLevel: Bool) -> String? {
        guard isTopLevel, let prefix = blockAnchorPrefix else { return nil }
        return "\(prefix)\(block.id)"
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock, inQuote: Bool) -> some View {
        switch block.kind {
        case .heading(let level, let content):
            headingView(level: level, text: content)

        case .paragraph(let content):
            let style: InlineTypographySpec = inQuote
                ? .quote(density: density, fontScale: fontScale)
                : .body(density: density, fontScale: fontScale)
            let spacing: CGFloat = inQuote
                ? (density == .document ? 5 : 3)
                : (density == .document ? 6 : (density == .regular ? 5 : 3))
            MarkdownInlineRenderer.render(content, style: style, highlightQuery: highlightQuery)
                .foregroundStyle(inQuote ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                .lineSpacing(spacing)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)

        case .list(let items):
            let listSpacing: CGFloat = switch density {
            case .document: 8
            case .regular: 6
            case .compact: 4
            }
            VStack(alignment: .leading, spacing: listSpacing) {
                ForEach(items) { item in
                    listItemView(item, inQuote: inQuote)
                }
            }

        case .blockquote, .blockquoteBlocks:
            if let childBlocks = block.kind.resolvedBlockquoteBlocks {
                blockquoteView(blocks: childBlocks)
            }

        case .callout(let kind, let childBlocks):
            MarkdownCalloutCard(kind: kind) {
                renderNestedBlocks(childBlocks, inQuote: false)
            }

        case .thematicBreak:
            Divider()
                .overlay(NousTheme.strongHairline)
                .padding(.vertical, density == .document ? 8 : 4)

        case .table(let headers, let alignments, let rows):
            MarkdownTableCard(
                headers: headers,
                alignments: alignments,
                rows: rows,
                highlightQuery: highlightQuery
            )

        case .codeBlock(let language, let code):
            if MermaidDiagramHelper.isMermaidLanguage(language) {
                let normalized = MermaidDiagramHelper.normalizeSource(code)
                let isIncomplete = isStreaming
                    && streamingIncompleteMermaidSource != nil
                    && normalized == streamingIncompleteMermaidSource
                MermaidDiagramCard(
                    code: code,
                    isStreaming: isStreaming,
                    streamingIncomplete: isIncomplete
                )
            } else if SvgDiagramHelper.isSvgCodeBlock(language: language, code: code) {
                let normalized = SvgDiagramHelper.normalizeSource(code)
                let isIncomplete = isStreaming
                    && streamingIncompleteSvgSource != nil
                    && normalized == streamingIncompleteSvgSource
                SvgDiagramCard(
                    code: code,
                    isStreaming: isStreaming,
                    streamingIncomplete: isIncomplete
                )
            } else {
                SyntaxCodeBlockCard(language: language, code: code)
            }

        case .inlineVisual(let title, let html):
            InlineVisualCardView(
                title: title,
                html: html,
                isStreaming: isStreaming
            )

        case .details(let summary, let innerBlocks):
            MarkdownDetailsDisclosure(summary: summary) {
                renderNestedBlocks(innerBlocks, inQuote: false)
            }

        case .outboundDraft(let draft):
            OutboundDraftCard(draft: draft)
        }
    }

    @ViewBuilder
    private func headingView(level: Int, text: String) -> some View {
        let style = InlineTypographySpec.heading(level: level, density: density, fontScale: fontScale)
        let topPad: CGFloat = switch (density, level) {
        case (.document, 1): 20
        case (.document, 2): 18
        case (.document, 3): 14
        case (.document, _): 8
        case (.regular, 1): 10
        case (.regular, 2): 9
        case (.regular, 3): 6
        case (.compact, 1): 6
        case (.compact, 2): 5
        case (.compact, 3): 4
        default: 3
        }
        let bottomPad: CGFloat = (density == .document && level <= 2) ? 4 : (level <= 2 ? 2 : 0)

        VStack(alignment: .leading, spacing: density == .document ? 7 : 5) {
            MarkdownInlineRenderer.render(text, style: style, highlightQuery: highlightQuery)
                .foregroundStyle(level == 6 ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            if (density == .document && (level == 1 || level == 2)) || (density != .document && level == 2) {
                Divider()
                    .overlay(level == 1 ? NousTheme.strongHairline : NousTheme.hairline)
            }
        }
        .padding(.top, topPad)
        .padding(.bottom, bottomPad)
    }

    @ViewBuilder
    private func renderNestedBlocks(_ nested: [MarkdownBlock], inQuote: Bool) -> some View {
        MarkdownNestedBlocksView(
            blocks: nested,
            store: store,
            density: density,
            isStreaming: isStreaming,
            fontScale: fontScale,
            highlightQuery: highlightQuery,
            inQuote: inQuote,
            streamingIncompleteMermaidSource: streamingIncompleteMermaidSource,
            streamingIncompleteSvgSource: streamingIncompleteSvgSource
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
        .padding(.vertical, density == .document ? 9 : 7)
        .padding(.horizontal, density == .document ? 12 : 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func listItemView(_ item: MarkdownListItem, inQuote: Bool) -> some View {
        let isCompleted = (item.isChecked == true)
        let style: InlineTypographySpec = inQuote
            ? .quote(density: density, fontScale: fontScale)
            : .body(density: density, fontScale: fontScale)
        let lineSpace: CGFloat = switch density {
        case .document: 5
        case .regular: 4
        case .compact: 2.5
        }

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
                                : (density == .compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
                        )
                        .foregroundStyle(NousTheme.accent)
                        .frame(minWidth: item.isOrdered ? 20 : 12, alignment: .leading)
                }
                MarkdownInlineRenderer.render(
                    item.text,
                    style: style,
                    muted: isCompleted,
                    highlightQuery: highlightQuery
                )
                .foregroundStyle(
                    isCompleted
                        ? NousTheme.inkMuted
                        : (inQuote ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                )
                .strikethrough(isCompleted, color: NousTheme.inkMuted.opacity(0.65))
                .lineSpacing(lineSpace)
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

private struct OptionalAnchorIdModifier: ViewModifier {
    let anchorId: String?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let anchorId {
            content.id(anchorId)
        } else {
            content
        }
    }
}

/// Concrete recursive `@ViewBuilder` container for nested Markdown blocks (blockquotes, callouts,
/// `<details>`, and nested list items) replacing `AnyView` type erasure to preserve SwiftUI structural identity.
private struct MarkdownNestedBlocksView: View {
    let blocks: [MarkdownBlock]
    let store: MultiHubStore?
    let density: MarkdownDensity
    let isStreaming: Bool
    let fontScale: CGFloat
    let highlightQuery: String
    let inQuote: Bool
    let streamingIncompleteMermaidSource: String?
    let streamingIncompleteSvgSource: String?

    var body: some View {
        VStack(alignment: .leading, spacing: inQuote ? 6 : 8) {
            ForEach(blocks) { block in
                nestedBlockView(block)
            }
        }
    }

    @ViewBuilder
    private func nestedBlockView(_ block: MarkdownBlock) -> some View {
        switch block.kind {
        case .heading(let level, let content):
            let style = InlineTypographySpec.heading(level: level, density: density, fontScale: fontScale)
            MarkdownInlineRenderer.render(content, style: style, highlightQuery: highlightQuery)
                .foregroundStyle(level == 6 ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)

        case .paragraph(let content):
            let style: InlineTypographySpec = inQuote
                ? .quote(density: density, fontScale: fontScale)
                : .body(density: density, fontScale: fontScale)
            let spacing: CGFloat = inQuote
                ? (density == .document ? 5 : 3)
                : (density == .document ? 6 : (density == .regular ? 5 : 3))
            MarkdownInlineRenderer.render(content, style: style, highlightQuery: highlightQuery)
                .foregroundStyle(inQuote ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                .lineSpacing(spacing)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)

        case .list(let items):
            let listSpacing: CGFloat = switch density {
            case .document: 8
            case .regular: 6
            case .compact: 4
            }
            VStack(alignment: .leading, spacing: listSpacing) {
                ForEach(items) { item in
                    nestedListItemView(item)
                }
            }

        case .blockquote, .blockquoteBlocks:
            if let childBlocks = block.kind.resolvedBlockquoteBlocks {
                HStack(alignment: .top, spacing: 10) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(NousTheme.accent.opacity(0.65))
                        .frame(width: 3)
                    MarkdownNestedBlocksView(
                        blocks: childBlocks,
                        store: store,
                        density: density,
                        isStreaming: isStreaming,
                        fontScale: fontScale,
                        highlightQuery: highlightQuery,
                        inQuote: true,
                        streamingIncompleteMermaidSource: streamingIncompleteMermaidSource,
                        streamingIncompleteSvgSource: streamingIncompleteSvgSource
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, density == .document ? 9 : 7)
                .padding(.horizontal, density == .document ? 12 : 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

        case .callout(let kind, let childBlocks):
            MarkdownCalloutCard(kind: kind) {
                MarkdownNestedBlocksView(
                    blocks: childBlocks,
                    store: store,
                    density: density,
                    isStreaming: isStreaming,
                    fontScale: fontScale,
                    highlightQuery: highlightQuery,
                    inQuote: false,
                    streamingIncompleteMermaidSource: streamingIncompleteMermaidSource,
                    streamingIncompleteSvgSource: streamingIncompleteSvgSource
                )
            }

        case .thematicBreak:
            Divider()
                .overlay(NousTheme.strongHairline)
                .padding(.vertical, density == .document ? 8 : 4)

        case .table(let headers, let alignments, let rows):
            MarkdownTableCard(
                headers: headers,
                alignments: alignments,
                rows: rows,
                highlightQuery: highlightQuery
            )

        case .codeBlock(let language, let code):
            if MermaidDiagramHelper.isMermaidLanguage(language) {
                let normalized = MermaidDiagramHelper.normalizeSource(code)
                let isIncomplete = isStreaming
                    && streamingIncompleteMermaidSource != nil
                    && normalized == streamingIncompleteMermaidSource
                MermaidDiagramCard(
                    code: code,
                    isStreaming: isStreaming,
                    streamingIncomplete: isIncomplete
                )
            } else if SvgDiagramHelper.isSvgCodeBlock(language: language, code: code) {
                let normalized = SvgDiagramHelper.normalizeSource(code)
                let isIncomplete = isStreaming
                    && streamingIncompleteSvgSource != nil
                    && normalized == streamingIncompleteSvgSource
                SvgDiagramCard(
                    code: code,
                    isStreaming: isStreaming,
                    streamingIncomplete: isIncomplete
                )
            } else {
                SyntaxCodeBlockCard(language: language, code: code)
            }

        case .inlineVisual(let title, let html):
            InlineVisualCardView(
                title: title,
                html: html,
                isStreaming: isStreaming
            )

        case .details(let summary, let innerBlocks):
            MarkdownDetailsDisclosure(summary: summary) {
                MarkdownNestedBlocksView(
                    blocks: innerBlocks,
                    store: store,
                    density: density,
                    isStreaming: isStreaming,
                    fontScale: fontScale,
                    highlightQuery: highlightQuery,
                    inQuote: false,
                    streamingIncompleteMermaidSource: streamingIncompleteMermaidSource,
                    streamingIncompleteSvgSource: streamingIncompleteSvgSource
                )
            }

        case .outboundDraft(let draft):
            OutboundDraftCard(draft: draft)
        }
    }

    private func nestedListItemView(_ item: MarkdownListItem) -> some View {
        let isCompleted = (item.isChecked == true)
        let style: InlineTypographySpec = inQuote
            ? .quote(density: density, fontScale: fontScale)
            : .body(density: density, fontScale: fontScale)
        let lineSpace: CGFloat = switch density {
        case .document: 5
        case .regular: 4
        case .compact: 2.5
        }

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
                                : (density == .compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
                        )
                        .foregroundStyle(NousTheme.accent)
                        .frame(minWidth: item.isOrdered ? 20 : 12, alignment: .leading)
                }
                MarkdownInlineRenderer.render(
                    item.text,
                    style: style,
                    muted: isCompleted,
                    highlightQuery: highlightQuery
                )
                .foregroundStyle(
                    isCompleted
                        ? NousTheme.inkMuted
                        : (inQuote ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                )
                .strikethrough(isCompleted, color: NousTheme.inkMuted.opacity(0.65))
                .lineSpacing(lineSpace)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            }

            if !item.nestedBlocks.isEmpty {
                MarkdownNestedBlocksView(
                    blocks: item.nestedBlocks,
                    store: store,
                    density: density,
                    isStreaming: isStreaming,
                    fontScale: fontScale,
                    highlightQuery: highlightQuery,
                    inQuote: inQuote,
                    streamingIncompleteMermaidSource: streamingIncompleteMermaidSource,
                    streamingIncompleteSvgSource: streamingIncompleteSvgSource
                )
                .padding(.leading, 20)
            }
        }
        .padding(.leading, CGFloat(item.indentLevel) * 14)
    }
}

// MARK: - GitHub-Style Alert Callout Card ([!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION])

private struct MarkdownCalloutCard<Content: View>: View {
    let kind: MarkdownCalloutKind
    @ViewBuilder let content: () -> Content

    private var accentColor: Color {
        switch kind {
        case .note: return NousTheme.accent
        case .tip: return NousTheme.ok
        case .important: return NousTheme.delegation
        case .warning: return NousTheme.warn
        case .caution: return NousTheme.danger
        }
    }

    private var iconName: String {
        switch kind {
        case .note: return "info.circle.fill"
        case .tip: return "lightbulb.fill"
        case .important: return "exclamationmark.bubble.fill"
        case .warning: return "exclamationmark.triangle.fill"
        case .caution: return "flame.fill"
        }
    }

    private var localizedTitle: String {
        switch kind {
        case .note: return L10n.t("Note", "备注")
        case .tip: return L10n.t("Tip", "提示")
        case .important: return L10n.t("Important", "重要")
        case .warning: return L10n.t("Warning", "注意")
        case .caution: return L10n.t("Caution", "警告")
        }
    }

    private var tintedBackground: Color {
        switch kind {
        case .note:
            return NousTheme.adaptive(light: 0xEFF6FF, dark: 0x172554, lightAlpha: 0.9, darkAlpha: 0.34)
        case .tip:
            return NousTheme.adaptive(light: 0xF0FDFA, dark: 0x134E4A, lightAlpha: 0.9, darkAlpha: 0.32)
        case .important:
            return NousTheme.adaptive(light: 0xF5F3FF, dark: 0x2E1065, lightAlpha: 0.9, darkAlpha: 0.34)
        case .warning:
            return NousTheme.adaptive(light: 0xFFFBEB, dark: 0x451A03, lightAlpha: 0.92, darkAlpha: 0.36)
        case .caution:
            return NousTheme.adaptive(light: 0xFEF2F2, dark: 0x450A0A, lightAlpha: 0.92, darkAlpha: 0.36)
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 11) {
            RoundedRectangle(cornerRadius: 2)
                .fill(accentColor)
                .frame(width: 3)

            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: iconName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(accentColor)
                    Text(localizedTitle)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(accentColor)
                }

                content()
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tintedBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(accentColor.opacity(0.24), lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("markdown-callout-\(kind.rawValue)")
    }
}

// MARK: - Inline Markdown Renderer (Scaled Code Font, Bold/Italic Code Traits, Autolink, <mark>, Soft Wraps)

private struct InlineTypographySpec {
    let baseFont: Font
    let basePointSize: CGFloat
    let baseWeight: Font.Weight
    let styleKey: String

    init(baseFont: Font, basePointSize: CGFloat, baseWeight: Font.Weight, styleKey: String? = nil) {
        self.baseFont = baseFont
        self.basePointSize = basePointSize
        self.baseWeight = baseWeight
        self.styleKey = styleKey ?? "\(String(format: "%.1f", basePointSize))-\(Self.weightTag(baseWeight))"
    }

    private static func weightTag(_ weight: Font.Weight) -> String {
        switch weight {
        case .bold: return "b"
        case .semibold: return "sb"
        case .medium: return "m"
        default: return "r"
        }
    }

    var codePointSize: CGFloat {
        max(10, round(basePointSize * 0.85 * 2) / 2)
    }

    func codeFont(bold: Bool, italic: Bool) -> Font {
        let weight: Font.Weight = bold ? .bold : (baseWeight == .bold ? .semibold : .regular)
        #if canImport(UIKit)
        let scaledSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: codePointSize)
        var font = Font.system(size: scaledSize, weight: weight, design: .monospaced)
        #else
        var font = Font.system(.callout, design: .monospaced).weight(weight)
        #endif
        if italic {
            font = font.italic()
        }
        return font
    }

    private static func dynamicDocumentFont(
        basePoints: CGFloat,
        textStyle: Font.TextStyle,
        weight: Font.Weight = .regular
    ) -> (font: Font, scaledPoints: CGFloat) {
        #if canImport(UIKit)
        let uiStyle: UIFont.TextStyle = switch textStyle {
        case .title: .title1
        case .title2: .title2
        case .title3: .title3
        case .headline: .headline
        case .subheadline: .subheadline
        case .footnote: .footnote
        case .caption: .caption1
        default: .body
        }
        let scaled = UIFontMetrics(forTextStyle: uiStyle).scaledValue(for: basePoints)
        return (.system(size: scaled, weight: weight), scaled)
        #else
        return (.system(textStyle).weight(weight), basePoints)
        #endif
    }

    static func body(density: MarkdownDensity, fontScale: CGFloat = 1.0) -> InlineTypographySpec {
        switch density {
        case .document:
            let pt = max(13, round(16 * fontScale * 2) / 2)
            let resolved = dynamicDocumentFont(basePoints: pt, textStyle: .body)
            return InlineTypographySpec(baseFont: resolved.font, basePointSize: resolved.scaledPoints, baseWeight: .regular)
        case .regular:
            return InlineTypographySpec(baseFont: .body, basePointSize: 16, baseWeight: .regular)
        case .compact:
            return InlineTypographySpec(baseFont: .subheadline, basePointSize: 14.5, baseWeight: .regular)
        }
    }

    static func quote(density: MarkdownDensity, fontScale: CGFloat = 1.0) -> InlineTypographySpec {
        switch density {
        case .document:
            let pt = max(12.5, round(15 * fontScale * 2) / 2)
            let resolved = dynamicDocumentFont(basePoints: pt, textStyle: .subheadline)
            return InlineTypographySpec(baseFont: resolved.font, basePointSize: resolved.scaledPoints, baseWeight: .regular)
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

    static func heading(level: Int, density: MarkdownDensity, fontScale: CGFloat = 1.0) -> InlineTypographySpec {
        if density == .document {
            let scale = max(0.85, min(1.35, fontScale))
            switch level {
            case 1:
                let pt = round(24 * scale)
                let resolved = dynamicDocumentFont(basePoints: pt, textStyle: .title2, weight: .bold)
                return InlineTypographySpec(baseFont: resolved.font, basePointSize: resolved.scaledPoints, baseWeight: .bold)
            case 2:
                let pt = round(20 * scale)
                let resolved = dynamicDocumentFont(basePoints: pt, textStyle: .title3, weight: .semibold)
                return InlineTypographySpec(baseFont: resolved.font, basePointSize: resolved.scaledPoints, baseWeight: .semibold)
            case 3:
                let pt = round(17.5 * scale)
                let resolved = dynamicDocumentFont(basePoints: pt, textStyle: .headline, weight: .semibold)
                return InlineTypographySpec(baseFont: resolved.font, basePointSize: resolved.scaledPoints, baseWeight: .semibold)
            case 4:
                let pt = round(16 * scale)
                let resolved = dynamicDocumentFont(basePoints: pt, textStyle: .subheadline, weight: .semibold)
                return InlineTypographySpec(baseFont: resolved.font, basePointSize: resolved.scaledPoints, baseWeight: .semibold)
            case 5:
                let pt = round(14.5 * scale)
                let resolved = dynamicDocumentFont(basePoints: pt, textStyle: .footnote, weight: .semibold)
                return InlineTypographySpec(baseFont: resolved.font, basePointSize: resolved.scaledPoints, baseWeight: .semibold)
            default:
                let pt = round(13.5 * scale)
                let resolved = dynamicDocumentFont(basePoints: pt, textStyle: .caption, weight: .semibold)
                return InlineTypographySpec(baseFont: resolved.font, basePointSize: resolved.scaledPoints, baseWeight: .semibold)
            }
        }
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

private final class InlineAttributedCacheBox: NSObject {
    let sourceText: String
    let attributed: AttributedString

    init(sourceText: String, attributed: AttributedString) {
        self.sourceText = sourceText
        self.attributed = attributed
    }
}

private enum MarkdownInlineRenderer {
    /// Crisp adaptive inline-code pill fill for short non-wrapping tokens.
    private static let inlineCodeBg = NousTheme.adaptive(
        light: 0xE2E8F0,
        dark: 0x262B36,
        lightAlpha: 0.68,
        darkAlpha: 0.88
    )
    /// High-contrast monospaced ink for long/multi-word inline code spans rendered without
    /// background fills (prevents SwiftUI/CoreText soft-wrap trailing bar artifacts).
    private static let longInlineCodeInk = NousTheme.adaptive(
        light: 0x0F5288,
        dark: 0x7DD3FC,
        lightAlpha: 1.0,
        darkAlpha: 1.0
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

    @MainActor private static let attributedCache: NSCache<NSString, InlineAttributedCacheBox> = {
        let c = NSCache<NSString, InlineAttributedCacheBox>()
        c.countLimit = 512
        c.totalCostLimit = 4 * 1024 * 1024
        return c
    }()

    @MainActor static func render(
        _ raw: String,
        style: InlineTypographySpec,
        muted: Bool = false,
        highlightQuery: String = ""
    ) -> Text {
        let cleanQuery = highlightQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let contentHash = CodeHighlightCache.fnv1a64(raw)
        let cacheKey = "\(style.styleKey)|\(muted ? 1 : 0)|\(cleanQuery)|\(raw.utf8.count)|\(contentHash)" as NSString
        if let hit = attributedCache.object(forKey: cacheKey), hit.sourceText == raw {
            return Text(hit.attributed)
        }

        let segments = splitMarkSegments(raw)
        var combined = AttributedString()
        for seg in segments {
            var part = renderMarkdownChunk(seg.text, style: style, muted: muted)
            if seg.isMarked {
                part.backgroundColor = markHighlightBg
            }
            combined.append(part)
        }
        if !cleanQuery.isEmpty {
            applySearchHighlights(query: cleanQuery, in: &combined)
        }
        attributedCache.setObject(
            InlineAttributedCacheBox(sourceText: raw, attributed: combined),
            forKey: cacheKey,
            cost: max(64, raw.utf8.count * 2)
        )
        return Text(combined)
    }

    private static func applySearchHighlights(query: String, in attributed: inout AttributedString) {
        let plain = String(attributed.characters)
        guard !plain.isEmpty else { return }
        var searchStart = plain.startIndex
        while searchStart < plain.endIndex,
              let range = plain.range(of: query, options: [.caseInsensitive, .diacriticInsensitive], range: searchStart..<plain.endIndex) {
            let lowerOffset = plain.distance(from: plain.startIndex, to: range.lowerBound)
            let upperOffset = plain.distance(from: plain.startIndex, to: range.upperBound)
            let attrStart = attributed.characters.index(attributed.startIndex, offsetBy: lowerOffset)
            let attrEnd = attributed.characters.index(attributed.startIndex, offsetBy: upperOffset)
            if attrStart < attrEnd {
                attributed[attrStart..<attrEnd].backgroundColor = markHighlightBg
            }
            searchStart = range.upperBound
        }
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

        // Apply baseFont across runs, preserve bold/italic traits on inline code runs,
        // and convert recognized inline-code file paths into tappable `nous-file://` links!
        for run in attributed.runs {
            let intent = run.inlinePresentationIntent
            let isCode = intent?.contains(.code) == true
            let isBold = intent?.contains(.stronglyEmphasized) == true
            let isItalic = intent?.contains(.emphasized) == true

            if isCode {
                attributed[run.range].font = style.codeFont(bold: isBold, italic: isItalic)
                let rawRunText = String(attributed[run.range].characters)
                let cleanCode = rawRunText.replacingOccurrences(of: "\u{200B}", with: "")
                let useBgPill = MarkdownInlineCodeStylePolicy.shouldUseBackgroundPill(cleanCode)

                if run.link == nil {
                    if let fileRef = ClickableFileRefParser.parse(
                        cleanCode,
                        allowBareKnownFiles: true,
                        allowBareRelativeFilename: false
                    ),
                       let dispatchUrl = ClickableFileRefParser.encodeDispatchURL(for: fileRef) {
                        attributed[run.range].link = dispatchUrl
                        attributed[run.range].foregroundColor = muted ? NousTheme.inkMuted : NousTheme.accent
                        if useBgPill {
                            attributed[run.range].backgroundColor = muted
                                ? inlineCodeBg.opacity(0.55)
                                : NousTheme.accentSoft
                        } else {
                            attributed[run.range].underlineStyle = .single
                        }
                        continue
                    }
                }
                if useBgPill {
                    attributed[run.range].backgroundColor = muted
                        ? inlineCodeBg.opacity(0.55)
                        : inlineCodeBg
                    if run.link != nil {
                        attributed[run.range].foregroundColor = muted ? NousTheme.inkMuted : NousTheme.accent
                    } else if muted {
                        attributed[run.range].foregroundColor = NousTheme.inkMuted
                    }
                } else {
                    // Omit backgroundColor on multi-word/long wrappable inline code so CoreText never
                    // stretches a gray/blue trailing bar to the right edge after soft line wraps.
                    if run.link != nil {
                        attributed[run.range].foregroundColor = muted ? NousTheme.inkMuted : NousTheme.accent
                    } else {
                        attributed[run.range].foregroundColor = muted ? NousTheme.inkMuted : longInlineCodeInk
                    }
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

// MARK: - Details Disclosure & Outbound Draft Cards

private struct MarkdownDetailsDisclosure<Content: View>: View {
    let summary: String
    @ViewBuilder let content: () -> Content
    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.selection()
                withAnimation(.easeInOut(duration: 0.18)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Text(summary)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 8)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(minHeight: 40, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().overlay(NousTheme.hairline)
                content()
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .transition(.opacity)
            }
        }
        .clipped()
        .frame(maxWidth: .infinity, alignment: .leading)
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("markdown-details-disclosure")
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
    var highlightQuery: String = ""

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

    private var columnCount: Int {
        max(headers.count, rows.map(\.count).max() ?? 0)
    }

    private static func plainTextEstimate(_ markdown: String) -> String {
        markdown
            .replacingOccurrences(of: "`", with: "")
            .replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "__", with: "")
            .replacingOccurrences(of: "~~", with: "")
    }

    private var columnWidths: [CGFloat] {
        let count = columnCount
        guard count > 0 else { return [] }
        let minColWidth: CGFloat = switch count {
        case 1: 320
        case 2: 170
        default: 96
        }
        let maxColWidth: CGFloat = 240
        let horizontalCellPadding: CGFloat = 22
        #if canImport(UIKit)
        let baseCaption = UIFont.preferredFont(forTextStyle: .caption1)
        let headerFont = UIFont.systemFont(ofSize: baseCaption.pointSize, weight: .semibold)
        let cellFont = baseCaption
        #endif

        var widths = Array(repeating: minColWidth, count: count)
        for col in 0..<count {
            var maxMeasured: CGFloat = 0
            if col < headers.count {
                let plain = Self.plainTextEstimate(headers[col])
                #if canImport(UIKit)
                let w = ceil((plain as NSString).size(withAttributes: [.font: headerFont]).width) + horizontalCellPadding
                #else
                let w = CGFloat(plain.count) * 7.5 + horizontalCellPadding
                #endif
                maxMeasured = max(maxMeasured, w)
            }
            for row in rows where col < row.count {
                let plain = Self.plainTextEstimate(row[col])
                #if canImport(UIKit)
                let w = ceil((plain as NSString).size(withAttributes: [.font: cellFont]).width) + horizontalCellPadding
                #else
                let w = CGFloat(plain.count) * 7.2 + horizontalCellPadding
                #endif
                maxMeasured = max(maxMeasured, w)
            }
            let trailingFadePad: CGFloat = (col == count - 1 && count >= 3) ? 14 : 0
            widths[col] = min(maxColWidth, max(minColWidth, maxMeasured)) + trailingFadePad
        }
        return widths
    }

    var body: some View {
        let colCount = columnCount
        let widths = columnWidths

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
                VStack(alignment: .leading, spacing: 0) {
                    // Header row with single contiguous edge-to-edge fill
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(0..<colCount, id: \.self) { colIdx in
                            let title = colIdx < headers.count ? headers[colIdx] : ""
                            let isLastCol = colIdx == colCount - 1
                            MarkdownInlineRenderer.render(title, style: .tableHeader(), highlightQuery: highlightQuery)
                                .foregroundStyle(NousTheme.inkPrimary)
                                .multilineTextAlignment(textAlignment(for: colIdx))
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: frameAlignment(for: colIdx))
                                .padding(.leading, 10)
                                .padding(.trailing, isLastCol && colCount >= 3 ? 24 : 10)
                                .padding(.vertical, 8)
                                .frame(width: widths[colIdx], alignment: frameAlignment(for: colIdx))
                                .textSelection(.enabled)
                            if !isLastCol {
                                Rectangle()
                                    .fill(NousTheme.hairline.opacity(0.75))
                                    .frame(width: 0.5)
                            }
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .background(Rectangle().fill(NousTheme.surfaceElevated))

                    // Data rows with seamless full-row Rectangle fill (zero per-cell gaps or rounded edges)
                    ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                        let rowFill = rowIdx % 2 == 1 ? NousTheme.surface.opacity(0.72) : NousTheme.cardBackground
                        Rectangle()
                            .fill(NousTheme.hairline)
                            .frame(height: 0.5)
                        HStack(alignment: .top, spacing: 0) {
                            ForEach(0..<colCount, id: \.self) { colIdx in
                                let cell = colIdx < row.count ? row[colIdx] : ""
                                let isLastCol = colIdx == colCount - 1
                                MarkdownInlineRenderer.render(cell, style: .tableCell(), highlightQuery: highlightQuery)
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .multilineTextAlignment(textAlignment(for: colIdx))
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: frameAlignment(for: colIdx))
                                    .padding(.leading, 10)
                                    .padding(.trailing, isLastCol && colCount >= 3 ? 24 : 10)
                                    .padding(.vertical, 7)
                                    .frame(width: widths[colIdx], alignment: frameAlignment(for: colIdx))
                                    .textSelection(.enabled)
                                if !isLastCol {
                                    Rectangle()
                                        .fill(NousTheme.hairline.opacity(0.55))
                                        .frame(width: 0.5)
                                }
                            }
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .background(Rectangle().fill(rowFill))
                    }
                }
            }
            .background(NousTheme.cardBackground)
            .overlay(alignment: .trailing) {
                ZStack(alignment: .trailing) {
                    LinearGradient(
                        colors: [NousTheme.cardBackground.opacity(0), NousTheme.cardBackground.opacity(0.92)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    .frame(width: 24)
                    if headers.count >= 3 {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(NousTheme.inkTertiary.opacity(0.75))
                            .padding(.trailing, 3)
                    }
                }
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
        guard col < alignments.count else { return .topLeading }
        switch alignments[col] {
        case .leading: return .topLeading
        case .center: return .top
        case .trailing: return .topTrailing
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

struct SyntaxCodeBlockCard: View {
    private static let collapseLineThreshold = 24
    private static let collapsedPreviewLines = 18

    let language: String
    let code: String

    @State private var wrapLines = false
    @State private var copied = false
    @State private var isExpanded = false
    @State private var showFullscreenSheet = false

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

    /// Tab-normalized text strictly for rendering (prevents 8-space Tab overflow and false blank
    /// wrapped lines in Go/Swift/Makefile snippets); clipboard copy always preserves raw `code`.
    private var displayVisibleCode: String {
        CodeBlockDisplayHelper.normalizeTabsForDisplay(visibleCode)
    }

    private var isDiff: Bool {
        CodeSyntaxTokenizer.isDiffLanguage(language)
    }

    private var highlightedCode: AttributedString {
        CodeHighlightCache.highlighted(code: displayVisibleCode, language: language)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 4) {
                if language.lowercased() == "mermaid" {
                    HStack(spacing: 4) {
                        Image(systemName: "point.3.connected.trianglepath.dotted")
                            .font(.caption2.weight(.semibold))
                        Text(L10n.t("Mermaid Diagram", "Mermaid 图表"))
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(NousTheme.delegation)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .background(NousTheme.delegation.opacity(0.13), in: Capsule())
                } else {
                    Text(language.isEmpty ? "code" : language.lowercased())
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(NousTheme.cardBackground.opacity(0.85), in: Capsule())
                }

                if isCollapsible {
                    Text(L10n.t("\(allLines.count) lines", "\(allLines.count) 行"))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkTertiary)
                }

                Spacer(minLength: 4)

                Button {
                    Haptics.selection()
                    wrapLines.toggle()
                } label: {
                    Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(wrapLines ? NousTheme.accent : NousTheme.inkSecondary)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("Toggle line wrap", "切换自动换行"))
                .accessibilityIdentifier("code-block-wrap-button")

                Button {
                    Haptics.light()
                    showFullscreenSheet = true
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("View code full screen", "全屏查看代码"))
                .accessibilityIdentifier("code-block-fullscreen-button")

                Button {
                    Haptics.light()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = code
                    #endif
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .font(.caption2.weight(.semibold))
                        Text(copied ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(copied ? NousTheme.ok : NousTheme.inkSecondary)
                    .padding(.horizontal, 6)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("code-block-copy-button")
            }
            .padding(.leading, 10)
            .padding(.trailing, 4)
            .frame(minHeight: 38)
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
        .sheet(isPresented: $showFullscreenSheet) {
            CodeBlockFullscreenSheet(language: language, code: code)
        }
    }

    @ViewBuilder
    private var diffBodyView: some View {
        let lines = displayVisibleCode.components(separatedBy: "\n")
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

private struct CodeBlockFullscreenSheet: View {
    let language: String
    let code: String

    @Environment(\.dismiss) private var dismiss
    @State private var wrapLines = false
    @State private var copied = false

    private var displayCode: String {
        CodeBlockDisplayHelper.normalizeTabsForDisplay(code)
    }

    private var highlighted: AttributedString {
        CodeHighlightCache.highlighted(code: displayCode, language: language)
    }

    var body: some View {
        NavigationStack {
            Group {
                if wrapLines {
                    ScrollView(.vertical, showsIndicators: true) {
                        Text(highlighted)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(16)
                    }
                } else {
                    ScrollView([.vertical, .horizontal], showsIndicators: true) {
                        Text(highlighted)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: true, vertical: true)
                            .padding(16)
                    }
                }
            }
            .background(NousTheme.codeBackground)
            .navigationTitle(language.isEmpty ? L10n.t("Code", "代码") : language.uppercased())
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .topBarLeading) {
                    Button {
                        Haptics.selection()
                        wrapLines.toggle()
                    } label: {
                        Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right")
                            .foregroundStyle(wrapLines ? NousTheme.accent : NousTheme.inkPrimary)
                    }
                    .accessibilityLabel(L10n.t("Toggle line wrap", "切换自动换行"))

                    Button {
                        Haptics.light()
                        #if canImport(UIKit)
                        UIPasteboard.general.string = code
                        #endif
                        copied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .foregroundStyle(copied ? NousTheme.ok : NousTheme.inkPrimary)
                    }
                    .accessibilityLabel(L10n.t("Copy code", "复制代码"))
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                        .accessibilityIdentifier("code-block-fullscreen-done")
                }
            }
        }
    }
}

// MARK: - Relay-Safe HubAuthenticatedImage (Off-MainActor ImageIO Downsampling) & Lightbox

#if canImport(UIKit)
enum ImageDownsampler {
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

/// Shared pan-offset clamping for fullscreen Image / Mermaid / SVG lightboxes so zoomed
/// content can never be dragged completely off-screen into empty space.
enum LightboxZoomClamp {
    static func clamp(offset: CGSize, scale: CGFloat, containerSize: CGSize) -> CGSize {
        guard scale > 1.01, containerSize.width > 0, containerSize.height > 0 else {
            return .zero
        }
        let maxX = max(0, (containerSize.width * (scale - 1.0)) / 2.0)
        let maxY = max(0, (containerSize.height * (scale - 1.0)) / 2.0)
        return CGSize(
            width: min(maxX, max(-maxX, offset.width)),
            height: min(maxY, max(-maxY, offset.height))
        )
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

    private func clampedOffset(_ proposed: CGSize, scale: CGFloat, in container: CGSize) -> CGSize {
        LightboxZoomClamp.clamp(offset: proposed, scale: scale, containerSize: container)
    }

    private func panGesture(in containerSize: CGSize) -> some Gesture {
        DragGesture()
            .onChanged { value in
                liveDrag = value.translation
            }
            .onEnded { value in
                let proposed = CGSize(
                    width: committedOffset.width + value.translation.width,
                    height: committedOffset.height + value.translation.height
                )
                committedOffset = clampedOffset(proposed, scale: committedScale, in: containerSize)
                liveDrag = .zero
            }
    }

    var body: some View {
        NavigationStack {
            GeometryReader { proxy in
                ZStack {
                    Color.black.ignoresSafeArea()
                    #if canImport(UIKit)
                    if let uiImage {
                        let proposed = CGSize(
                            width: committedOffset.width + liveDrag.width,
                            height: committedOffset.height + liveDrag.height
                        )
                        let boundedOffset = clampedOffset(proposed, scale: effectiveScale, in: proxy.size)

                        Image(uiImage: uiImage)
                            .resizable()
                            .scaledToFit()
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .scaleEffect(effectiveScale)
                            .offset(effectiveScale > 1.01 ? boundedOffset : .zero)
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
                                        } else {
                                            withAnimation(.easeOut(duration: 0.16)) {
                                                committedOffset = clampedOffset(committedOffset, scale: committedScale, in: proxy.size)
                                            }
                                        }
                                    }
                            )
                            // Only attach pan gesture when zoomed in (> 1.01x) so native swipe-down-to-dismiss works at 1x!
                            .gesture(panGesture(in: proxy.size), including: committedScale > 1.01 ? .all : .none)
                            .onTapGesture(count: 2) {
                                Haptics.light()
                                withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                                    if committedScale > 1.2 {
                                        committedScale = 1.0
                                        committedOffset = .zero
                                    } else {
                                        committedScale = 2.5
                                        committedOffset = clampedOffset(committedOffset, scale: 2.5, in: proxy.size)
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
