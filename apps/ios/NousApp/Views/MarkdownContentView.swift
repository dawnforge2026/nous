import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

private final class ParsedMarkdownBlocksBox: NSObject {
    let blocks: [MarkdownBlock]
    init(_ blocks: [MarkdownBlock]) {
        self.blocks = blocks
    }
}

private enum MarkdownBlockCache {
    @MainActor private static let cache: NSCache<NSString, ParsedMarkdownBlocksBox> = {
        let c = NSCache<NSString, ParsedMarkdownBlocksBox>()
        c.countLimit = 64
        c.totalCostLimit = 2 * 1024 * 1024
        return c
    }()

    @MainActor static func blocks(for text: String) -> [MarkdownBlock] {
        guard !text.isEmpty else { return [] }
        let key = text as NSString
        if let hit = cache.object(forKey: key) {
            return hit.blocks
        }
        let parsed = MarkdownBlockParser.parse(text)
        cache.setObject(ParsedMarkdownBlocksBox(parsed), forKey: key, cost: text.utf8.count)
        return parsed
    }
}

/// True block-level Calm Precision SwiftUI Markdown renderer backed by `MarkdownBlockParser`
/// & `CodeSyntaxTokenizer`:
/// - H1–H4 headings, unordered/ordered/checkbox lists, accent-rail blockquotes, thematic breaks
/// - Horizontally scrollable GFM Markdown Tables with header row, alternating rows & Copy button
/// - Syntax-highlighted fenced code blocks (Swift, TS/JS, Python, Rust, Go, Bash, JSON, SQL)
///   with language pill, line-wrap toggle & haptic Copy button
/// - Relay-safe `HubAuthenticatedImage` thumbnails + pinch/pan/double-tap/share `ImageLightboxSheet`
struct MarkdownContentView: View, Equatable {
    let text: String
    var artifacts: [ArtifactRef] = []
    var store: MultiHubStore? = nil

    @State private var lightboxArtifact: ArtifactRef? = nil

    nonisolated static func == (lhs: MarkdownContentView, rhs: MarkdownContentView) -> Bool {
        lhs.text == rhs.text && lhs.artifacts == rhs.artifacts
    }

    private var blocks: [MarkdownBlock] {
        MarkdownBlockCache.blocks(for: text)
    }

    private var imageArtifacts: [ArtifactRef] {
        artifacts.filter { $0.mime.lowercased().hasPrefix("image/") }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(blocks) { block in
                switch block.kind {
                case .heading(let level, let content):
                    headingView(level: level, text: content)

                case .paragraph(let content):
                    inlineMarkdownText(content)
                        .font(.body)
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)

                case .list(let items):
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(items) { item in
                            listItemView(item)
                        }
                    }

                case .blockquote(let content):
                    HStack(alignment: .top, spacing: 10) {
                        RoundedRectangle(cornerRadius: 2)
                            .fill(NousTheme.accent.opacity(0.65))
                            .frame(width: 3)
                        inlineMarkdownText(content)
                            .font(.subheadline)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 6)
                    .padding(.horizontal, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                case .thematicBreak:
                    Divider()
                        .overlay(NousTheme.strongHairline)
                        .padding(.vertical, 4)

                case .table(let headers, let alignments, let rows):
                    MarkdownTableCard(headers: headers, alignments: alignments, rows: rows)

                case .codeBlock(let language, let code):
                    SyntaxCodeBlockCard(language: language, code: code)
                }
            }

            if !imageArtifacts.isEmpty {
                ArtifactThumbnailStrip(artifacts: imageArtifacts, store: store) { tapped in
                    lightboxArtifact = tapped
                }
            }
        }
        .sheet(item: $lightboxArtifact) { artifact in
            ImageLightboxSheet(artifact: artifact, store: store)
        }
    }

    @ViewBuilder
    private func headingView(level: Int, text: String) -> some View {
        let font: Font = switch level {
        case 1: .title2.weight(.bold)
        case 2: .title3.weight(.semibold)
        case 3: .headline.weight(.semibold)
        default: .subheadline.weight(.semibold)
        }
        inlineMarkdownText(text)
            .font(font)
            .foregroundStyle(NousTheme.inkPrimary)
            .padding(.top, level <= 2 ? 6 : 3)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func listItemView(_ item: MarkdownListItem) -> some View {
        let isCompleted = (item.isChecked == true)
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            if let checked = item.isChecked {
                Image(systemName: checked ? "checkmark.square.fill" : "square")
                    .font(.subheadline)
                    .foregroundStyle(checked ? NousTheme.ok.opacity(0.85) : NousTheme.inkTertiary)
                    .frame(width: 18, alignment: .leading)
            } else {
                Text(item.marker)
                    .font(item.isOrdered ? .subheadline.monospacedDigit().weight(.medium) : .body.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                    .frame(minWidth: item.isOrdered ? 20 : 12, alignment: .leading)
            }
            inlineMarkdownText(item.text, muted: isCompleted)
                .font(.body)
                .foregroundStyle(isCompleted ? NousTheme.inkMuted : NousTheme.inkPrimary)
                .strikethrough(isCompleted, color: NousTheme.inkMuted.opacity(0.65))
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.leading, CGFloat(item.indentLevel) * 14)
    }

    private func inlineMarkdownText(_ raw: String, muted: Bool = false) -> Text {
        MarkdownInlineRenderer.render(raw, baseFont: .body, codeFont: .system(.callout, design: .monospaced), muted: muted)
    }
}

/// Shared inline Markdown helper rendering bold, italic, links, and styled inline code pills
/// across paragraphs, list items, blockquotes, and GFM table cells.
private enum MarkdownInlineRenderer {
    static func render(
        _ raw: String,
        baseFont: Font = .body,
        codeFont: Font = .system(.callout, design: .monospaced),
        muted: Bool = false
    ) -> Text {
        if var attributed = try? AttributedString(
            markdown: raw,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            if muted {
                attributed.foregroundColor = NousTheme.inkMuted
            }
            for run in attributed.runs {
                if let intent = run.inlinePresentationIntent, intent.contains(.code) {
                    attributed[run.range].font = codeFont
                    attributed[run.range].backgroundColor = muted
                        ? NousTheme.surfaceSubtle.opacity(0.6)
                        : NousTheme.surfaceSubtle
                    if muted {
                        attributed[run.range].foregroundColor = NousTheme.inkMuted
                    }
                }
            }
            return Text(attributed)
        }
        return Text(raw)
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
                            MarkdownInlineRenderer.render(
                                title,
                                baseFont: .caption.weight(.semibold),
                                codeFont: .system(.caption2, design: .monospaced)
                            )
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .multilineTextAlignment(textAlignment(for: colIdx))
                            .frame(minWidth: 84, maxWidth: 220, alignment: frameAlignment(for: colIdx))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                        }
                    }
                    .background(NousTheme.surfaceElevated)

                    ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                        Divider().overlay(NousTheme.hairline)
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { colIdx, cell in
                                MarkdownInlineRenderer.render(
                                    cell,
                                    baseFont: .caption,
                                    codeFont: .system(.caption2, design: .monospaced)
                                )
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkPrimary)
                                .multilineTextAlignment(textAlignment(for: colIdx))
                                .frame(minWidth: 84, maxWidth: 220, alignment: frameAlignment(for: colIdx))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                            }
                        }
                        .background(rowIdx % 2 == 1 ? NousTheme.surface.opacity(0.65) : NousTheme.cardBackground)
                    }
                }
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

// MARK: - Syntax-Highlighted Fenced Code Block Card

private struct SyntaxCodeBlockCard: View {
    let language: String
    let code: String

    @State private var wrapLines = false
    @State private var copied = false

    private var highlightedCode: AttributedString {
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
            }
            result.append(part)
        }
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(language.isEmpty ? "code" : language.lowercased())
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(NousTheme.cardBackground.opacity(0.8), in: Capsule())

                Spacer()

                Button {
                    Haptics.selection()
                    wrapLines.toggle()
                } label: {
                    Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right.text.vertical")
                        .font(.caption2)
                        .foregroundStyle(wrapLines ? NousTheme.accent : NousTheme.inkSecondary)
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
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(NousTheme.codeHeaderBackground)

            if wrapLines {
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
                        .padding(.trailing, 20)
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
        }
        .background(NousTheme.codeBackground)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )
    }
}

// MARK: - Relay-Safe HubAuthenticatedImage & Lightbox

struct ArtifactThumbnailStrip: View {
    let artifacts: [ArtifactRef]
    var store: MultiHubStore?
    let onTap: (ArtifactRef) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(artifacts) { artifact in
                    HubAuthenticatedImage(artifact: artifact, store: store)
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
/// ensuring reliable rendering across BOTH Direct LAN/VPN and E2EE Relay tunnels.
struct HubAuthenticatedImage: View {
    let artifact: ArtifactRef
    var store: MultiHubStore?
    var contentMode: ContentMode = .fill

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
        if let store {
            if let data = try? await store.fetchArtifactData(
                artifactId: artifact.artifactId,
                downloadUrl: artifact.downloadUrl
            ), let img = UIImage(data: data) {
                loadedImage = img
                return
            }
        }
        if let rawUrl = artifact.downloadUrl, let url = URL(string: rawUrl),
           let (data, _) = try? await URLSession.shared.data(from: url),
           let img = UIImage(data: data) {
            loadedImage = img
            return
        }
        failed = true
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
    #if canImport(UIKit)
    @State private var loadedData: Data? = nil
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
                            SimultaneousGesture(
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
                                    },
                                DragGesture()
                                    .onChanged { value in
                                        if effectiveScale > 1.01 {
                                            liveDrag = value.translation
                                        }
                                    }
                                    .onEnded { value in
                                        if effectiveScale > 1.01 {
                                            committedOffset = CGSize(
                                                width: committedOffset.width + value.translation.width,
                                                height: committedOffset.height + value.translation.height
                                            )
                                        }
                                        liveDrag = .zero
                                    }
                            )
                        )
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
                } else {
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
            .task {
                #if canImport(UIKit)
                if let store, let data = try? await store.fetchArtifactData(
                    artifactId: artifact.artifactId,
                    downloadUrl: artifact.downloadUrl
                ) {
                    loadedData = data
                    uiImage = UIImage(data: data)
                    return
                }
                if let rawUrl = artifact.downloadUrl, let url = URL(string: rawUrl),
                   let (data, _) = try? await URLSession.shared.data(from: url) {
                    loadedData = data
                    uiImage = UIImage(data: data)
                }
                #endif
            }
        }
    }
}
