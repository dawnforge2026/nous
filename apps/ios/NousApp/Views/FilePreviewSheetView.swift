import AVFoundation
import AVKit
import ImageIO
import NousCore
import Observation
import SwiftUI
#if canImport(PDFKit)
import PDFKit
#endif
#if canImport(UIKit)
import UIKit
import UniformTypeIdentifiers
#endif

// MARK: - Navigation Item & Reader Font Scale

struct FilePreviewNavItem: Hashable, Sendable {
    let ref: ClickableFileRef
    let target: FilePreviewTarget
    let resolvedPath: String
}

struct FilePreviewFolderNavItem: Hashable, Sendable {
    let sessionId: String?
    let nodeId: String
    let rootCwd: String
    let relPath: String
}

private enum ReaderFontScalePreset: Double, CaseIterable, Identifiable {
    case compact = 0.9
    case standard = 1.0
    case comfortable = 1.15

    var id: Double { rawValue }

    @MainActor var label: String {
        switch self {
        case .compact: return L10n.t("Small", "小")
        case .standard: return L10n.t("Standard", "标准")
        case .comfortable: return L10n.t("Comfortable", "舒适")
        }
    }

    static func nearest(to value: Double) -> ReaderFontScalePreset {
        if value < 0.95 { return .compact }
        if value > 1.07 { return .comfortable }
        return .standard
    }
}

private struct ShareableFileItem: Identifiable {
    let id = UUID()
    let subject: String
    let mimeType: String?
    let tempFileURL: URL?
    let tempDirURL: URL?
    let fallbackText: String?
    let fallbackData: Data?
    #if canImport(UIKit)
    let fallbackImage: UIImage?
    #endif
}

// MARK: - Root File Preview Sheet

/// Reading-first Mobile File & Markdown Previewer supporting Markdown (with GitHub Callouts,
/// TOC Outline, Find-in-Document, Font Scale, and nested doc-to-doc navigation),
/// virtualized line-numbered syntax-highlighted code, native `UIScrollView`-backed zoomable images,
/// native PDFKit with search & page indicator, and friendly binary/error states over Direct LAN and E2EE Relay.
struct FilePreviewSheetView: View {
    var store: MultiHubStore?
    let initialRef: ClickableFileRef
    let target: FilePreviewTarget

    @State private var navPath = NavigationPath()

    var body: some View {
        NavigationStack(path: $navPath) {
            FilePreviewDocumentScreen(
                store: store,
                ref: initialRef,
                resolvedPath: initialRef.path,
                target: target,
                isRoot: true,
                onPushNested: { next in
                    navPath.append(next)
                },
                onBrowseFolder: { folder in
                    navPath.append(folder)
                }
            )
            .navigationDestination(for: FilePreviewNavItem.self) { item in
                FilePreviewDocumentScreen(
                    store: store,
                    ref: item.ref,
                    resolvedPath: item.resolvedPath,
                    target: item.target,
                    isRoot: false,
                    onPushNested: { next in
                        navPath.append(next)
                    },
                    onBrowseFolder: { folder in
                        navPath.append(folder)
                    }
                )
            }
            .navigationDestination(for: FilePreviewFolderNavItem.self) { folder in
                if let store {
                    WorkspaceFilesBrowserView(
                        store: store,
                        sessionId: folder.sessionId,
                        nodeId: folder.nodeId,
                        rootCwd: folder.rootCwd,
                        relPath: folder.relPath
                    )
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Document Reader Screen (Reusable for Root Sheet & Pushed NavigationStack Destinations)

struct FilePreviewDocumentScreen: View {
    var store: MultiHubStore?
    let ref: ClickableFileRef
    let resolvedPath: String
    let target: FilePreviewTarget
    let isRoot: Bool
    var onPushNested: ((FilePreviewNavItem) -> Void)? = nil
    var onBrowseFolder: ((FilePreviewFolderNavItem) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @AppStorage("nous.ios.reader.fontScale") private var storedFontScale: Double = 1.0

    @State private var preview: FilePreviewResponse? = nil
    @State private var loadError: FilePreviewError? = nil
    @State private var isLoading = true
    @State private var reloadToken = 0

    // Markdown & Code reader modes
    @State private var showRawSource = false
    @State private var wrapCodeLines: Bool = {
        #if canImport(UIKit)
        return CompactDiffGutterFormatter.defaultWrapCodeLines(viewportWidth: Double(UIScreen.main.bounds.width))
        #else
        return false
        #endif
    }()
    @State private var didUserToggleWrap = false
    @State private var showOutlineSheet = false
    @State private var pendingScrollHeadingId: Int? = nil

    // Sleek NavBar path popover & floating pill chrome toggle
    @State private var showPathInfoPopover = false
    @State private var isImageChromeHidden = false

    // Local nested navigation fallback when pushed outside FilePreviewSheetView (e.g. from WorkspaceFilesBrowserView)
    @State private var localNestedFile: FilePreviewNavItem? = nil
    @State private var localNestedFolder: FilePreviewFolderNavItem? = nil

    // Reading progress (0...1 on iOS 18+)
    @State private var readingProgress: Double = 0
    @State private var showReadingProgress = false

    // Find in Document (Markdown, Code, and PDFKit!)
    @State private var isFindBarPresented = false
    @State private var findQuery: String = ""
    @State private var activeFindIndex: Int = 0
    @State private var findScrollTrigger = 0
    @FocusState private var isFindFieldFocused: Bool

    // Binary decoded artifacts (NEVER retain redundant rawBinaryData copies across nested NavigationStack pushes)
    @State private var hasLoadedBinaryPayload = false
    @State private var isLoadingBinary = false
    @State private var binaryError: String? = nil
    #if canImport(UIKit)
    @State private var decodedImage: UIImage? = nil
    @State private var imagePixelSize: CGSize? = nil
    #endif
    #if canImport(PDFKit)
    @State private var pdfDocument: PDFDocument? = nil
    @State private var pdfCurrentPage: Int = 1
    @State private var pdfPageCount: Int = 0
    @State private var pdfFindSelections: [PDFSelection] = []
    #endif

    // Pre-split & whole-file highlighted code cache (populated ONCE on load / fontScale change — NEVER in body!)
    @State private var cachedCodeLines: [String] = []
    @State private var cachedHighlightedLines: [AttributedString] = []
    @State private var cachedMarkdownBlocks: [MarkdownBlock] = []
    @State private var cachedHeadings: [MarkdownHeadingEntry] = []

    @Environment(\.colorScheme) private var colorScheme

    // Feedback & sharing
    @State private var copiedPath = false
    @State private var copiedContent = false
    @State private var externalOpenMessage: String? = nil
    @State private var shareItem: ShareableFileItem? = nil
    @State private var createdShareTempDirs: [URL] = []

    // SVG file preview state (Preview / Source + backdrop switcher)
    @State private var svgSourceText: String? = nil
    @State private var svgShowSource = false
    @State private var svgBackdrop: SvgBackdropMode = .checkerboard

    // Video & Audio dual-track playback state (Direct Range streaming + E2EE Relay 2 MiB chunked download)
    @State private var mediaController = FileMediaPlaybackController()
    @State private var isPreparingMediaShare = false

    private var readerFontScale: CGFloat {
        CGFloat(max(0.85, min(1.3, storedFontScale)))
    }

    private var displayName: String {
        preview?.name ?? ref.fileName
    }

    private var effectivePath: String {
        preview?.path ?? resolvedPath
    }

    private var isMarkdownRendered: Bool {
        preview?.kind == .markdown && !showRawSource
    }

    private var isTextOrCode: Bool {
        guard let kind = preview?.kind else { return false }
        return kind == .markdown || kind == .text
    }

    private var isPdfMode: Bool {
        preview?.kind == .pdf
    }

    private var supportsFindInDocument: Bool {
        if isTextOrCode { return true }
        if isSvgPreview && svgShowSource { return true }
        #if canImport(PDFKit)
        if isPdfMode && pdfDocument != nil { return true }
        #endif
        return false
    }

    private var isShowingCodeSurface: Bool {
        guard let p = preview else { return false }
        if p.kind == .text { return true }
        if p.kind == .markdown && showRawSource { return true }
        if isSvgPreview && svgShowSource { return true }
        return false
    }

    private var parsedMarkdownBlocks: [MarkdownBlock] {
        cachedMarkdownBlocks
    }

    private var headings: [MarkdownHeadingEntry] {
        cachedHeadings
    }

    private var isSvgPreview: Bool {
        guard let p = preview else { return false }
        return SvgDiagramHelper.isSvgFile(mimeType: p.mimeType, fileNameOrPath: p.path)
    }

    private var svgRenderTheme: MermaidRenderTheme {
        colorScheme == .dark ? .dark : .light
    }

    private var codeLines: [String] {
        cachedCodeLines
    }

    private func pushNestedFile(_ item: FilePreviewNavItem) {
        if let onPushNested {
            onPushNested(item)
        } else {
            localNestedFile = item
        }
    }

    private func pushBrowseFolder(_ item: FilePreviewFolderNavItem) {
        if let onBrowseFolder {
            onBrowseFolder(item)
        } else {
            localNestedFolder = item
        }
    }

    private func rebuildCodeAndMarkdownCaches() {
        if preview?.kind == .markdown, let content = preview?.content, !content.isEmpty {
            let blocks = MarkdownBlockCache.blocks(for: content, bypassCache: false)
            cachedMarkdownBlocks = blocks
            cachedHeadings = MarkdownBlockParser.extractHeadings(from: blocks)
        } else {
            cachedMarkdownBlocks = []
            cachedHeadings = []
        }

        let rawCode: String? = isSvgPreview ? (svgSourceText ?? preview?.content) : preview?.content
        guard let rawCode, !rawCode.isEmpty else {
            cachedCodeLines = []
            cachedHighlightedLines = []
            return
        }
        let normalized = rawCode
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        cachedCodeLines = normalized.components(separatedBy: "\n")
        let fontSize = round(12.5 * readerFontScale * 2) / 2
        cachedHighlightedLines = CodeHighlightCache.highlightedLines(
            code: normalized,
            language: effectiveCodeLanguage,
            fontSize: fontSize
        )
    }

    private var effectiveCodeLanguage: String {
        if isSvgPreview { return "xml" }
        if let lang = preview?.language?.trimmingCharacters(in: .whitespacesAndNewlines), !lang.isEmpty {
            return lang
        }
        if preview?.kind == .markdown { return "markdown" }
        let ext = (preview?.ext ?? "").trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
        return ext.isEmpty ? "text" : ext
    }

    private var resolvedBrowseNodeId: String? {
        if let nid = preview?.nodeId, !nid.isEmpty { return nid }
        if let nid = target.nodeId, !nid.isEmpty { return nid }
        if let sid = target.sessionId,
           let session = store?.snapshot.sessions.first(where: { $0.id == sid }),
           !session.nodeId.isEmpty {
            return session.nodeId
        }
        return nil
    }

    private var resolvedBrowseFolderItem: FilePreviewFolderNavItem? {
        guard store != nil, let nodeId = resolvedBrowseNodeId else { return nil }
        let path = effectivePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return nil }

        let isAbsolute = path.hasPrefix("/")
            || (path.count >= 3 && path[path.index(after: path.startIndex)] == ":")
        if isAbsolute {
            return FilePreviewFolderNavItem(
                sessionId: target.sessionId,
                nodeId: nodeId,
                rootCwd: path,
                relPath: ""
            )
        }
        if let cwd = target.cwd, !cwd.isEmpty {
            return FilePreviewFolderNavItem(
                sessionId: target.sessionId,
                nodeId: nodeId,
                rootCwd: cwd,
                relPath: path
            )
        }
        if let sid = target.sessionId,
           let session = store?.snapshot.sessions.first(where: { $0.id == sid }) {
            if let wt = session.worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines), !wt.isEmpty {
                return FilePreviewFolderNavItem(
                    sessionId: target.sessionId,
                    nodeId: nodeId,
                    rootCwd: wt,
                    relPath: path
                )
            }
            if let pid = session.projectId,
               let repo = store?.snapshot.projects.first(where: { $0.id == pid })?.repoPath.trimmingCharacters(in: .whitespacesAndNewlines),
               !repo.isEmpty {
                return FilePreviewFolderNavItem(
                    sessionId: target.sessionId,
                    nodeId: nodeId,
                    rootCwd: repo,
                    relPath: path
                )
            }
        }
        return FilePreviewFolderNavItem(
            sessionId: target.sessionId,
            nodeId: nodeId,
            rootCwd: path,
            relPath: ""
        )
    }

    private var nodeDisplayName: String? {
        guard let nid = resolvedBrowseNodeId else { return nil }
        return store?.snapshot.nodes.first(where: { $0.id == nid })?.name ?? nid
    }

    private var metadataSubtitle: String {
        if isLoading && preview == nil {
            return ref.lineRangeLabel.map { "#\($0)" } ?? L10n.t("Loading…", "加载中…")
        }
        if loadError != nil {
            return L10n.t("Preview unavailable", "预览不可用")
        }
        guard let p = preview else {
            return ref.lineRangeLabel.map { "#\($0)" } ?? L10n.t("Loading…", "加载中…")
        }
        var parts: [String] = []
        switch p.kind {
        case .markdown:
            parts.append("Markdown")
        case .text:
            let langLabel = (p.language?.isEmpty == false ? p.language! : p.ext.trimmingCharacters(in: CharacterSet(charactersIn: ".")))
            parts.append(langLabel.isEmpty ? "Text" : langLabel.capitalized)
        case .image:
            let extLabel = p.ext.trimmingCharacters(in: CharacterSet(charactersIn: ".")).uppercased()
            parts.append(extLabel.isEmpty ? "Image" : extLabel)
            #if canImport(UIKit)
            if let px = imagePixelSize, px.width > 0, px.height > 0 {
                parts.append("\(Int(px.width))×\(Int(px.height))")
            }
            #endif
        case .pdf:
            parts.append("PDF")
        case .video:
            parts.append(p.mediaFileExtension.uppercased())
        case .audio:
            parts.append(p.mediaFileExtension.uppercased())
        case .binary:
            parts.append(L10n.t("Binary", "二进制"))
        }
        if p.size > 0 {
            parts.append(Self.formattedBytes(p.size))
        }
        if let range = ref.lineRangeLabel {
            parts.append("#\(range)")
        } else if let nodeName = nodeDisplayName {
            parts.append(nodeName)
        }
        return parts.joined(separator: " · ")
    }

    // Find match targets: block IDs in rendered markdown, 1-indexed lines in code, PDFSelections in PDF
    private var markdownFindMatchBlockIds: [Int] {
        let q = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isFindBarPresented, !q.isEmpty, isMarkdownRendered else { return [] }
        return parsedMarkdownBlocks.compactMap { block in
            Self.blockPlainText(block).localizedCaseInsensitiveContains(q) ? block.id : nil
        }
    }

    private var codeFindMatchLines: [Int] {
        let q = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isFindBarPresented, !q.isEmpty, isShowingCodeSurface else { return [] }
        var matches: [Int] = []
        for (idx, line) in codeLines.enumerated() where line.localizedCaseInsensitiveContains(q) {
            matches.append(idx + 1)
        }
        return matches
    }

    private var totalFindMatches: Int {
        if isMarkdownRendered { return markdownFindMatchBlockIds.count }
        if isShowingCodeSurface { return codeFindMatchLines.count }
        #if canImport(PDFKit)
        if isPdfMode { return pdfFindSelections.count }
        #endif
        return 0
    }

    private var clampedFindIndex: Int {
        guard totalFindMatches > 0 else { return 0 }
        return min(max(0, activeFindIndex), totalFindMatches - 1)
    }

    private var activeFindBlockId: Int? {
        guard isMarkdownRendered, !markdownFindMatchBlockIds.isEmpty else { return nil }
        return markdownFindMatchBlockIds[clampedFindIndex]
    }

    private var activeFindCodeLine: Int? {
        guard isShowingCodeSurface, !codeFindMatchLines.isEmpty else { return nil }
        return codeFindMatchLines[clampedFindIndex]
    }

    private var shouldShowFloatingBottomPill: Bool {
        guard !isLoading, loadError == nil, let p = preview else { return false }
        if p.kind == .binary { return false }
        if p.kind == .video { return false }
        if p.kind == .image && !svgShowSource && isImageChromeHidden { return false }
        return true
    }

    // MARK: - Body

    var body: some View {
        ZStack(alignment: .bottom) {
            VStack(spacing: 0) {
                readingProgressHairline

                if isFindBarPresented && supportsFindInDocument {
                    inlineFindBar
                        .transition(.move(edge: .top).combined(with: .opacity))
                }

                if let p = preview, p.truncated {
                    truncatedBanner(preview: p)
                }

                if let toast = externalOpenMessage {
                    externalOpenToastBanner(toast)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }

                mainContentArea
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }

            if shouldShowFloatingBottomPill {
                floatingBottomPillToolbar
                    .padding(.horizontal, 16)
                    .padding(.bottom, 12)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeInOut(duration: 0.2), value: isImageChromeHidden)
        .background(isMarkdownRendered ? NousTheme.canvas : NousTheme.surface)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if isRoot {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("file-preview-done-button")
                }
            }

            ToolbarItem(placement: .principal) {
                Button {
                    Haptics.light()
                    showPathInfoPopover = true
                } label: {
                    VStack(spacing: 1) {
                        HStack(spacing: 3) {
                            Text(displayName)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .accessibilityIdentifier("file-preview-title")
                            Image(systemName: "chevron.down")
                                .font(.system(size: 8, weight: .bold))
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                        Text(metadataSubtitle)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .accessibilityIdentifier("file-preview-subtitle")
                    }
                    .frame(maxWidth: 235)
                }
                .buttonStyle(.plain)
                .popover(isPresented: $showPathInfoPopover, arrowEdge: .top) {
                    pathInfoPopoverContent
                        .presentationCompactAdaptation(.popover)
                }
                .accessibilityIdentifier("file-preview-title-popover-button")
            }

            ToolbarItemGroup(placement: .topBarTrailing) {
                if preview?.kind == .video && canShareCurrentFile {
                    Button {
                        Haptics.light()
                        prepareShare()
                    } label: {
                        if isPreparingMediaShare {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "square.and.arrow.up")
                                .font(.subheadline.weight(.medium))
                        }
                    }
                    .disabled(isPreparingMediaShare)
                    .accessibilityLabel(L10n.t("Share Video", "分享视频"))
                    .accessibilityIdentifier("file-preview-share-button")
                }
                moreToolbarMenu
            }
        }
        .sheet(isPresented: $showOutlineSheet) {
            DocumentOutlineSheet(headings: headings) { selected in
                showOutlineSheet = false
                pendingScrollHeadingId = selected.id
            }
        }
        .sheet(item: $shareItem, onDismiss: {
            cleanupAllShareTempDirs()
        }) { item in
            FilePreviewActivityShareSheet(item: item) {
                if let dir = item.tempDirURL {
                    cleanupShareTempDir(dir)
                }
            }
        }
        .navigationDestination(item: $localNestedFile) { item in
            FilePreviewDocumentScreen(
                store: store,
                ref: item.ref,
                resolvedPath: item.resolvedPath,
                target: item.target,
                isRoot: false
            )
        }
        .navigationDestination(item: $localNestedFolder) { folder in
            if let store {
                WorkspaceFilesBrowserView(
                    store: store,
                    sessionId: folder.sessionId,
                    nodeId: folder.nodeId,
                    rootCwd: folder.rootCwd,
                    relPath: folder.relPath
                )
            }
        }
        .onDisappear {
            mediaController.teardown()
            cleanupAllShareTempDirs()
        }
        .task(id: "\(resolvedPath)|\(reloadToken)") {
            await loadPreview()
        }
        .onChange(of: findQuery) { _, _ in
            activeFindIndex = 0
            updatePdfSearchMatches()
            findScrollTrigger += 1
        }
        .onChange(of: showRawSource) { _, _ in
            activeFindIndex = 0
            readingProgress = 0
            showReadingProgress = false
        }
        .onChange(of: storedFontScale) { _, _ in
            rebuildCodeAndMarkdownCaches()
        }
        .onChange(of: svgSourceText) { _, _ in
            rebuildCodeAndMarkdownCaches()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-sheet")
    }

    // MARK: - Reading Progress Hairline & Path Popover

    private var readingProgressHairline: some View {
        ZStack(alignment: .leading) {
            Rectangle()
                .fill(NousTheme.hairline)
                .frame(height: 1)

            if showReadingProgress && readingProgress > 0.005 {
                GeometryReader { geo in
                    Rectangle()
                        .fill(NousTheme.accent)
                        .frame(
                            width: max(4, geo.size.width * min(1, max(0, readingProgress))),
                            height: 2
                        )
                }
                .frame(height: 2)
            }
        }
        .frame(height: showReadingProgress ? 2 : 1)
    }

    private var pathInfoPopoverContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(displayName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if let nodeName = nodeDisplayName {
                    HStack(spacing: 4) {
                        Image(systemName: "desktopcomputer")
                            .font(.system(size: 10, weight: .semibold))
                        Text(nodeName)
                            .font(.caption2.weight(.medium))
                            .lineLimit(1)
                    }
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(NousTheme.surfaceElevated, in: Capsule())
                }
            }

            Text(effectivePath)
                .font(.caption.monospaced())
                .foregroundStyle(NousTheme.inkSecondary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))

            if let range = ref.lineRangeLabel {
                Label(
                    L10n.t("Referenced lines: \(range)", "引用行范围：\(range)"),
                    systemImage: "number"
                )
                .font(.caption2.monospaced())
                .foregroundStyle(NousTheme.accent)
            }

            Button {
                copyText(effectivePath)
                copiedPath = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                    copiedPath = false
                }
            } label: {
                Label(
                    copiedPath ? L10n.t("Path Copied", "已复制路径") : L10n.t("Copy Full Path", "复制完整路径"),
                    systemImage: copiedPath ? "checkmark.circle.fill" : "doc.on.doc"
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(copiedPath ? NousTheme.ok : NousTheme.accent)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
                .background(NousTheme.accentSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("file-preview-breadcrumb-copy")
        }
        .padding(14)
        .frame(minWidth: 260, maxWidth: 340)
    }

    // MARK: - Sleek Floating Bottom Pill Toolbar

    private var floatingBottomPillToolbar: some View {
        HStack(spacing: 4) {
            if isMarkdownRendered {
                pillIconButton(
                    icon: "magnifyingglass",
                    label: L10n.t("Find", "查找"),
                    isActive: isFindBarPresented,
                    identifier: "file-preview-find-button"
                ) {
                    toggleFindBar()
                }

                if headings.count >= 2 {
                    pillDivider
                    pillIconButton(
                        icon: "list.bullet.indent",
                        label: L10n.t("Outline", "目录"),
                        isActive: showOutlineSheet,
                        identifier: "file-preview-toc-button"
                    ) {
                        Haptics.light()
                        showOutlineSheet = true
                    }
                }

                pillDivider
                fontScaleMenuButton

                if canShareCurrentFile {
                    pillDivider
                    pillIconButton(
                        icon: "square.and.arrow.up",
                        label: L10n.t("Share", "分享"),
                        isActive: false,
                        identifier: "file-preview-share-button"
                    ) {
                        Haptics.light()
                        prepareShare()
                    }
                }
            } else if isShowingCodeSurface {
                if preview?.kind == .markdown {
                    Button {
                        Haptics.selection()
                        withAnimation(.easeInOut(duration: 0.16)) {
                            showRawSource = false
                        }
                    } label: {
                        Label(L10n.t("Rendered", "渲染"), systemImage: "doc.richtext")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("file-preview-back-to-rendered-button")
                    pillDivider
                } else if isSvgPreview {
                    Button {
                        Haptics.selection()
                        withAnimation(.easeInOut(duration: 0.16)) {
                            svgShowSource = false
                        }
                    } label: {
                        Label(L10n.t("Preview", "预览"), systemImage: "photo")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("file-svg-view-toggle")
                    pillDivider
                }

                pillIconButton(
                    icon: "magnifyingglass",
                    label: L10n.t("Find", "查找"),
                    isActive: isFindBarPresented,
                    identifier: "file-preview-find-button"
                ) {
                    toggleFindBar()
                }

                pillDivider

                pillIconButton(
                    icon: wrapCodeLines ? "text.alignleft" : "arrow.left.and.right",
                    label: L10n.t("Wrap", "换行"),
                    isActive: wrapCodeLines,
                    identifier: "file-preview-wrap-toggle"
                ) {
                    Haptics.selection()
                    didUserToggleWrap = true
                    wrapCodeLines.toggle()
                }

                pillDivider
                fontScaleMenuButton

                if canShareCurrentFile {
                    pillDivider
                    pillIconButton(
                        icon: "square.and.arrow.up",
                        label: L10n.t("Share", "分享"),
                        isActive: false,
                        identifier: "file-preview-share-button"
                    ) {
                        Haptics.light()
                        prepareShare()
                    }
                }
            } else if preview?.kind == .image {
                if isSvgPreview {
                    Button {
                        Haptics.selection()
                        withAnimation(.easeInOut(duration: 0.16)) {
                            svgShowSource.toggle()
                        }
                    } label: {
                        Label(L10n.t("Source", "源码"), systemImage: "chevron.left.forwardslash.chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("file-svg-view-toggle")

                    pillDivider

                    Menu {
                        ForEach(SvgBackdropMode.allCases, id: \.self) { mode in
                            Button {
                                Haptics.selection()
                                svgBackdrop = mode
                            } label: {
                                HStack {
                                    Text(L10n.t(mode.englishLabel, mode.chineseLabel))
                                    if svgBackdrop == mode {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                            .accessibilityIdentifier("file-svg-bg-\(mode.rawValue)")
                        }
                    } label: {
                        Label(L10n.t("Bg", "背景"), systemImage: "square.on.square.dashed")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 7)
                    }
                    .accessibilityIdentifier("file-svg-bg-menu")
                } else {
                    #if canImport(UIKit)
                    if let px = imagePixelSize, px.width > 0, px.height > 0 {
                        Text("\(Int(px.width)) × \(Int(px.height))")
                            .font(.caption2.monospacedDigit().weight(.medium))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 10)
                    }
                    #endif
                }

                if canShareCurrentFile {
                    pillDivider
                    pillIconButton(
                        icon: "square.and.arrow.up",
                        label: L10n.t("Share", "分享"),
                        isActive: false,
                        identifier: "file-preview-share-button"
                    ) {
                        Haptics.light()
                        prepareShare()
                    }
                }
            } else if isPdfMode {
                #if canImport(PDFKit)
                if pdfPageCount > 0 {
                    Text(L10n.t("Page \(pdfCurrentPage) / \(pdfPageCount)", "第 \(pdfCurrentPage) / \(pdfPageCount) 页"))
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .padding(.horizontal, 10)
                        .accessibilityIdentifier("file-preview-pdf-page-indicator")
                    pillDivider
                }
                #endif

                pillIconButton(
                    icon: "magnifyingglass",
                    label: L10n.t("Find", "查找"),
                    isActive: isFindBarPresented,
                    identifier: "file-preview-find-button"
                ) {
                    toggleFindBar()
                }

                if canShareCurrentFile {
                    pillDivider
                    pillIconButton(
                        icon: "square.and.arrow.up",
                        label: L10n.t("Share", "分享"),
                        isActive: false,
                        identifier: "file-preview-share-button"
                    ) {
                        Haptics.light()
                        prepareShare()
                    }
                }
            } else if let p = preview, p.kind == .audio {
                Text(p.mediaFileExtension.uppercased())
                    .font(.caption2.monospaced().weight(.bold))
                    .foregroundStyle(NousTheme.accent)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(NousTheme.accentSoft, in: Capsule())

                if p.size > 0 {
                    Text(Self.formattedBytes(p.size))
                        .font(.caption2.monospacedDigit().weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 4)
                }

                if canShareCurrentFile {
                    pillDivider
                    if isPreparingMediaShare {
                        ProgressView()
                            .controlSize(.small)
                            .frame(width: 36, height: 32)
                    } else {
                        pillIconButton(
                            icon: "square.and.arrow.up",
                            label: L10n.t("Share", "分享"),
                            isActive: false,
                            identifier: "file-preview-share-button"
                        ) {
                            Haptics.light()
                            prepareShare()
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(.regularMaterial, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(NousTheme.strongHairline, lineWidth: 0.75)
        )
        .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.35 : 0.12), radius: 14, x: 0, y: 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-floating-pill")
    }

    private var pillDivider: some View {
        Rectangle()
            .fill(NousTheme.hairline)
            .frame(width: 1, height: 18)
            .padding(.horizontal, 2)
    }

    private func pillIconButton(
        icon: String,
        label: String,
        isActive: Bool,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(isActive ? NousTheme.accent : NousTheme.inkPrimary)
                .frame(width: 36, height: 32)
                .background(
                    isActive ? NousTheme.accentSoft : Color.clear,
                    in: Capsule()
                )
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }

    private var fontScaleMenuButton: some View {
        Menu {
            ForEach(ReaderFontScalePreset.allCases) { preset in
                Button {
                    Haptics.selection()
                    storedFontScale = preset.rawValue
                } label: {
                    HStack {
                        Text(preset.label)
                        if ReaderFontScalePreset.nearest(to: storedFontScale) == preset {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }
        } label: {
            Text("Aa")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .frame(width: 36, height: 32)
                .contentShape(Capsule())
        }
        .accessibilityLabel(L10n.t("Reader Font Size", "阅读字号"))
        .accessibilityIdentifier("file-preview-font-scale-menu")
    }

    private func toggleFindBar() {
        Haptics.light()
        withAnimation(.easeInOut(duration: 0.18)) {
            isFindBarPresented.toggle()
        }
        if isFindBarPresented {
            isFindFieldFocused = true
        } else {
            findQuery = ""
            #if canImport(PDFKit)
            pdfFindSelections = []
            #endif
        }
    }

    // MARK: - More Menu

    private var moreToolbarMenu: some View {
        Menu {
            if preview?.kind == .markdown {
                Button {
                    Haptics.selection()
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showRawSource.toggle()
                    }
                } label: {
                    Label(
                        showRawSource
                            ? L10n.t("Rendered View", "渲染阅读视图")
                            : L10n.t("Raw Source", "查看 Markdown 源码"),
                        systemImage: showRawSource ? "doc.richtext" : "doc.plaintext"
                    )
                }
                .accessibilityIdentifier("file-preview-toggle-raw-button")
            }

            if let content = (isSvgPreview ? (svgSourceText ?? preview?.content) : preview?.content),
               !content.isEmpty {
                Button {
                    copyText(content)
                    copiedContent = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                        copiedContent = false
                    }
                } label: {
                    Label(
                        copiedContent
                            ? L10n.t("Content Copied", "已复制全文")
                            : L10n.t("Copy Full Content", "复制全文内容"),
                        systemImage: copiedContent ? "checkmark" : "doc.on.doc"
                    )
                }
            }

            Button {
                copyText(effectivePath)
                copiedPath = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                    copiedPath = false
                }
            } label: {
                Label(L10n.t("Copy Path", "复制文件路径"), systemImage: "link")
            }

            Divider()

            Button {
                Haptics.light()
                reloadToken += 1
            } label: {
                Label(L10n.t("Refresh", "重新加载"), systemImage: "arrow.clockwise")
            }

            if store != nil && target.isResolvable {
                Button {
                    Haptics.medium()
                    Task { await openInDesktopVSCode() }
                } label: {
                    Label(L10n.t("Open in Desktop VS Code", "在桌面 VS Code 打开"), systemImage: "macwindow")
                }
            }
        } label: {
            Image(systemName: "ellipsis.circle")
                .font(.subheadline.weight(.medium))
        }
        .accessibilityLabel(L10n.t("File Actions", "文件操作"))
        .accessibilityIdentifier("file-preview-more-menu")
    }

    // MARK: - Inline Find Bar

    private var inlineFindBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkTertiary)
                TextField(L10n.t("Find in document…", "在文档中查找…"), text: $findQuery)
                    .font(.subheadline)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($isFindFieldFocused)
                    .submitLabel(.search)
                    .onSubmit { stepFindMatch(delta: 1) }
                    .accessibilityIdentifier("file-preview-find-input")
                if !findQuery.isEmpty {
                    Button {
                        findQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 9, style: .continuous))

            if !findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(totalFindMatches > 0 ? "\(clampedFindIndex + 1)/\(totalFindMatches)" : "0/0")
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(totalFindMatches > 0 ? NousTheme.inkSecondary : NousTheme.warn)
                    .fixedSize()
                    .accessibilityIdentifier("file-preview-find-count")
            }

            Button {
                stepFindMatch(delta: -1)
            } label: {
                Image(systemName: "chevron.up")
                    .font(.caption.weight(.semibold))
                    .frame(width: 28, height: 28)
                    .background(NousTheme.surfaceElevated, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(totalFindMatches == 0)
            .opacity(totalFindMatches == 0 ? 0.4 : 1)
            .accessibilityIdentifier("file-preview-find-prev")

            Button {
                stepFindMatch(delta: 1)
            } label: {
                Image(systemName: "chevron.down")
                    .font(.caption.weight(.semibold))
                    .frame(width: 28, height: 28)
                    .background(NousTheme.surfaceElevated, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(totalFindMatches == 0)
            .opacity(totalFindMatches == 0 ? 0.4 : 1)
            .accessibilityIdentifier("file-preview-find-next")

            Button(L10n.t("Done", "完成")) {
                withAnimation(.easeInOut(duration: 0.16)) {
                    isFindBarPresented = false
                    findQuery = ""
                    #if canImport(PDFKit)
                    pdfFindSelections = []
                    #endif
                }
                isFindFieldFocused = false
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(NousTheme.accent)
            .accessibilityIdentifier("file-preview-find-close")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(NousTheme.surface)
        .overlay(alignment: .bottom) {
            Divider().overlay(NousTheme.hairline)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-find-bar")
    }

    private func stepFindMatch(delta: Int) {
        guard totalFindMatches > 0 else { return }
        Haptics.selection()
        activeFindIndex = (clampedFindIndex + delta + totalFindMatches) % totalFindMatches
        findScrollTrigger += 1
    }

    private func updatePdfSearchMatches() {
        #if canImport(PDFKit)
        guard isPdfMode, let doc = pdfDocument else {
            pdfFindSelections = []
            return
        }
        let q = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isFindBarPresented, !q.isEmpty else {
            pdfFindSelections = []
            return
        }
        pdfFindSelections = doc.findString(q, withOptions: .caseInsensitive)
        #endif
    }

    // MARK: - Banners

    private func truncatedBanner(preview: FilePreviewResponse) -> some View {
        let shownBytes = preview.content?.utf8.count ?? preview.maxBytes
        return HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(NousTheme.warn)
            Text(
                L10n.t(
                    "Large file — showing first \(Self.formattedBytes(shownBytes)) of \(Self.formattedBytes(preview.size))",
                    "文件较大，仅展示前 \(Self.formattedBytes(shownBytes))（共 \(Self.formattedBytes(preview.size))）"
                )
            )
            .font(.caption2.weight(.medium))
            .foregroundStyle(NousTheme.inkPrimary)
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(NousTheme.warn.opacity(0.11))
        .overlay(alignment: .bottom) {
            Divider().overlay(NousTheme.warn.opacity(0.25))
        }
    }

    private func externalOpenToastBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(NousTheme.ok)
            Text(message)
                .font(.caption2.weight(.medium))
                .foregroundStyle(NousTheme.inkPrimary)
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(NousTheme.ok.opacity(0.11))
    }

    // MARK: - Main Content Dispatcher

    @ViewBuilder
    private var mainContentArea: some View {
        if isLoading {
            loadingSkeletonView
        } else if let error = loadError {
            friendlyErrorCard(error: error)
        } else if let p = preview {
            let isStreamableMedia = (p.kind == .video || p.kind == .audio) && p.streamable
            if p.tooLarge && (p.content == nil || p.content?.isEmpty == true) && p.kind != .image && p.kind != .pdf && !isStreamableMedia {
                friendlyErrorCard(
                    error: FilePreviewError(
                        code: .fileTooLarge,
                        status: 413,
                        message: L10n.t(
                            "This file is \(Self.formattedBytes(p.size)), exceeding the \(Self.formattedBytes(p.maxBytes)) inline preview limit.",
                            "文件大小 \(Self.formattedBytes(p.size))，超出内联预览上限（\(Self.formattedBytes(p.maxBytes))）。"
                        )
                    )
                )
            } else {
                switch p.kind {
                case .markdown:
                    if showRawSource {
                        codeReaderView(preview: p)
                    } else {
                        markdownReaderView(preview: p)
                    }
                case .text:
                    codeReaderView(preview: p)
                case .image:
                    imageReaderView(preview: p)
                case .pdf:
                    pdfReaderView(preview: p)
                case .video:
                    videoReaderView(preview: p)
                case .audio:
                    audioReaderView(preview: p)
                case .binary:
                    binaryUnsupportedCard(preview: p)
                }
            }
        }
    }

    // MARK: - 1. Reading-First Markdown Reader

    private func markdownReaderView(preview: FilePreviewResponse) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let content = preview.content, !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        MarkdownContentView(
                            text: content,
                            store: store,
                            density: .document,
                            fontScale: readerFontScale,
                            highlightQuery: isFindBarPresented ? findQuery : "",
                            headingAnchorPrefix: "doc-heading-",
                            blockAnchorPrefix: "doc-block-"
                        )
                        .environment(\.nousFilePreviewContext, target)
                        .environment(\.nousOpenFilePreview) { tappedRef in
                            let nextPath = ClickableFileRefParser.resolvePath(tappedRef, relativeToFile: preview.path)
                            pushNestedFile(
                                FilePreviewNavItem(
                                    ref: tappedRef,
                                    target: target,
                                    resolvedPath: nextPath
                                )
                            )
                        }
                    } else {
                        emptyFilePlaceholder
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 16)
                .padding(.bottom, 84)
                .frame(maxWidth: 740, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .center)
            }
            .background(NousTheme.canvas)
            .modifier(ReadingScrollProgressModifier(progress: $readingProgress, isVisible: $showReadingProgress))
            .onChange(of: pendingScrollHeadingId) { _, targetId in
                guard let targetId else { return }
                pendingScrollHeadingId = nil
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                    withAnimation(.easeInOut(duration: 0.25)) {
                        proxy.scrollTo("doc-heading-\(targetId)", anchor: .top)
                    }
                }
            }
            .onChange(of: findScrollTrigger) { _, _ in
                if let blockId = activeFindBlockId {
                    let targetAnchorId = markdownFindScrollAnchorId(for: blockId)
                    withAnimation(.easeInOut(duration: 0.2)) {
                        proxy.scrollTo(targetAnchorId, anchor: .center)
                    }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("file-preview-markdown-reader")
        }
    }

    private func markdownFindScrollAnchorId(for blockId: Int) -> String {
        if headings.contains(where: { $0.id == blockId }) {
            return "doc-heading-\(blockId)"
        }
        return "doc-block-\(blockId)"
    }

    // MARK: - 2. Virtualized Line-Numbered Syntax-Highlighted Code Viewer

    private func codeReaderView(preview: FilePreviewResponse) -> some View {
        let lines = codeLines
        let gutterDigits = max(2, String(lines.count).count)
        let gutterWidth = CGFloat(gutterDigits) * 8.0 + 14
        let fontSize = round(12.5 * readerFontScale * 2) / 2
        let highlightRange: ClosedRange<Int>? = {
            guard let start = ref.startLine, start >= 1 else { return nil }
            let end = max(start, ref.endLine ?? start)
            return start...end
        }()

        return Group {
            if lines.isEmpty || (lines.count == 1 && lines[0].isEmpty) {
                emptyFilePlaceholder
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(NousTheme.codeBackground)
            } else {
                GeometryReader { containerGeo in
                    ScrollViewReader { proxy in
                        let codeStack = LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(lines.enumerated()), id: \.offset) { idx, lineText in
                                let lineNumber = idx + 1
                                let isTargetLine = highlightRange?.contains(lineNumber) == true
                                let isFindActive = activeFindCodeLine == lineNumber
                                let isFindMatch = !isFindActive
                                    && isFindBarPresented
                                    && !findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                    && lineText.localizedCaseInsensitiveContains(findQuery.trimmingCharacters(in: .whitespacesAndNewlines))

                                codeLineRow(
                                    lineNumber: lineNumber,
                                    text: lineText,
                                    highlighted: idx < cachedHighlightedLines.count ? cachedHighlightedLines[idx] : nil,
                                    fontSize: fontSize,
                                    gutterWidth: gutterWidth,
                                    wrap: wrapCodeLines,
                                    isTargetHighlighted: isTargetLine,
                                    isFindActive: isFindActive,
                                    isFindMatch: isFindMatch
                                )
                                .id("code-line-\(lineNumber)")
                            }
                        }
                        .padding(.top, 8)
                        .padding(.bottom, 84)

                        Group {
                            if wrapCodeLines {
                                ScrollView(.vertical) {
                                    codeStack
                                }
                            } else {
                                ScrollView([.vertical, .horizontal]) {
                                    codeStack
                                        .frame(minWidth: containerGeo.size.width, alignment: .leading)
                                }
                            }
                        }
                        .background(NousTheme.codeBackground)
                        .modifier(ReadingScrollProgressModifier(progress: $readingProgress, isVisible: $showReadingProgress))
                        .onAppear {
                            if !didUserToggleWrap {
                                wrapCodeLines = CompactDiffGutterFormatter.defaultWrapCodeLines(
                                    viewportWidth: Double(containerGeo.size.width)
                                )
                            }
                            if let start = ref.startLine, start >= 1, start <= lines.count {
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                                    proxy.scrollTo("code-line-\(start)", anchor: .center)
                                }
                            }
                        }
                        .onChange(of: findScrollTrigger) { _, _ in
                            if let matchLine = activeFindCodeLine {
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    proxy.scrollTo("code-line-\(matchLine)", anchor: .center)
                                }
                            }
                        }
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-code-reader")
    }

    private func codeLineRow(
        lineNumber: Int,
        text: String,
        highlighted: AttributedString?,
        fontSize: CGFloat,
        gutterWidth: CGFloat,
        wrap: Bool,
        isTargetHighlighted: Bool,
        isFindActive: Bool,
        isFindMatch: Bool
    ) -> some View {
        let rowBg: Color = {
            if isFindActive { return NousTheme.warn.opacity(0.24) }
            if isFindMatch { return NousTheme.warn.opacity(0.11) }
            if isTargetHighlighted { return NousTheme.accent.opacity(0.13) }
            return Color.clear
        }()

        let renderedLine: AttributedString = highlighted ?? {
            var fallback = AttributedString(text.isEmpty ? " " : text)
            fallback.font = .system(size: fontSize, design: .monospaced)
            fallback.foregroundColor = NousTheme.inkPrimary
            return fallback
        }()

        return HStack(alignment: .top, spacing: 0) {
            Rectangle()
                .fill(isTargetHighlighted ? NousTheme.accent : (isFindActive ? NousTheme.warn : Color.clear))
                .frame(width: 3)

            Text("\(lineNumber)")
                .font(.system(size: max(10.5, fontSize - 1), design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(isTargetHighlighted ? NousTheme.accent : NousTheme.inkTertiary)
                .frame(width: gutterWidth, alignment: .trailing)
                .padding(.trailing, 8)
                .padding(.vertical, 2.5)

            Rectangle()
                .fill(NousTheme.hairline)
                .frame(width: 1)

            Text(renderedLine)
                .textSelection(.enabled)
                .fixedSize(horizontal: !wrap, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 2.5)
        }
        .background(rowBg)
    }

    // MARK: - 3. Native UIScrollView-Backed Zoomable Image Reader (including `.svg`)

    private var svgCanvasBackground: Color {
        switch svgBackdrop {
        case .light: return Color.white
        case .dark: return Color(red: 0x13 / 255.0, green: 0x15 / 255.0, blue: 0x19 / 255.0)
        case .auto:
            return colorScheme == .dark
                ? Color(red: 0x13 / 255.0, green: 0x15 / 255.0, blue: 0x19 / 255.0)
                : Color.white
        case .checkerboard:
            return colorScheme == .dark
                ? Color(red: 0x1A / 255.0, green: 0x1D / 255.0, blue: 0x24 / 255.0)
                : Color(red: 0xF3 / 255.0, green: 0xF4 / 255.0, blue: 0xF6 / 255.0)
        }
    }

    private func imageReaderView(preview: FilePreviewResponse) -> some View {
        Group {
            if isSvgPreview && svgShowSource {
                codeReaderView(preview: preview)
            } else {
                ZStack {
                    (isSvgPreview ? svgCanvasBackground : NousTheme.surface).ignoresSafeArea()
                    #if canImport(UIKit)
                    if let uiImage = decodedImage {
                        ZoomableScrollImageView(
                            image: uiImage,
                            onSingleTap: {
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    isImageChromeHidden.toggle()
                                }
                            }
                        )
                        .accessibilityIdentifier(isSvgPreview ? "file-preview-svg-image" : "file-preview-raster-image")
                    } else if isLoadingBinary {
                        VStack(spacing: 10) {
                            ProgressView()
                            Text(isSvgPreview ? L10n.t("Rendering SVG…", "正在渲染 SVG…") : L10n.t("Loading image…", "正在加载图片…"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    } else {
                        VStack(spacing: 10) {
                            Image(systemName: "photo.badge.exclamationmark")
                                .font(.largeTitle)
                                .foregroundStyle(NousTheme.inkTertiary)
                            Text(binaryError ?? L10n.t("Unable to load image", "无法加载图片"))
                                .font(.subheadline)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .multilineTextAlignment(.center)
                            Button {
                                Task { await loadRawBinary(for: preview, bypassCache: true) }
                            } label: {
                                Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NousTheme.primaryButtonFg)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(NousTheme.primaryButtonBg, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(24)
                    }
                    #else
                    Text(L10n.t("Image preview unavailable on this platform.", "当前平台不支持图片预览。"))
                        .foregroundStyle(NousTheme.inkSecondary)
                    #endif
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-image-reader")
        .task(id: "\(isSvgPreview)|\(svgBackdrop.rawValue)|\(svgRenderTheme.rawValue)") {
            guard isSvgPreview, let svgText = svgSourceText, !svgText.isEmpty else { return }
            await rerasterizeSvgPreview(svgText: svgText)
        }
    }

    // MARK: - 4. Native PDFKit Reader with Page Indicator, Find & Obsidian Dark Background

    private func pdfReaderView(preview: FilePreviewResponse) -> some View {
        VStack(spacing: 0) {
            #if canImport(PDFKit) && canImport(UIKit)
            if let doc = pdfDocument {
                PDFKitDocumentRepresentable(
                    document: doc,
                    colorScheme: colorScheme,
                    highlightedSelections: isFindBarPresented ? pdfFindSelections : [],
                    activeSelectionIndex: clampedFindIndex,
                    findScrollTrigger: findScrollTrigger,
                    onPageChanged: { page, total in
                        pdfCurrentPage = page
                        pdfPageCount = total
                    }
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if isLoadingBinary {
                VStack(spacing: 10) {
                    ProgressView()
                    Text(L10n.t("Loading PDF…", "正在加载 PDF…"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                VStack(spacing: 10) {
                    Image(systemName: "doc.richtext")
                        .font(.largeTitle)
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(binaryError ?? L10n.t("Unable to load PDF document", "无法加载 PDF 文档"))
                        .font(.subheadline)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .multilineTextAlignment(.center)
                    Button {
                        Task { await loadRawBinary(for: preview, bypassCache: true) }
                    } label: {
                        Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.primaryButtonFg)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(NousTheme.primaryButtonBg, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            #else
            binaryUnsupportedCard(preview: preview)
            #endif
        }
        .background(NousTheme.surface)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-pdf-reader")
    }

    // MARK: - 4b. Native Video Reader (Direct Range Streaming + E2EE Relay Chunked Fallback)

    private func videoReaderView(preview: FilePreviewResponse) -> some View {
        ZStack {
            Color.black.ignoresSafeArea()

            if let player = mediaController.player {
                VideoPlayer(player: player)
                    .ignoresSafeArea(edges: .bottom)
                    .accessibilityIdentifier("file-preview-video-player")
            } else if mediaController.isLoading {
                VStack(spacing: 14) {
                    if let progress = mediaController.downloadProgress {
                        ProgressView(value: progress, total: 1.0)
                            .progressViewStyle(.linear)
                            .tint(.white)
                            .frame(maxWidth: 240)
                        Text("\(Int(round(progress * 100)))%")
                            .font(.subheadline.monospacedDigit().weight(.semibold))
                            .foregroundStyle(.white)
                        if preview.size > 0 {
                            let downloadedBytes = Int(Double(preview.size) * progress)
                            Text("\(Self.formattedBytes(downloadedBytes)) / \(Self.formattedBytes(preview.size))")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.white.opacity(0.68))
                        }
                    } else {
                        ProgressView()
                            .tint(.white)
                            .controlSize(.large)
                    }
                    if !mediaController.statusMessage.isEmpty {
                        Text(mediaController.statusMessage)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.white.opacity(0.84))
                            .multilineTextAlignment(.center)
                    }
                    if mediaController.downloadProgress == nil && preview.size > 0 {
                        Text(Self.formattedBytes(preview.size))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.white.opacity(0.6))
                    }
                }
                .padding(24)
            } else {
                VStack(spacing: 14) {
                    Image(systemName: "video.slash.fill")
                        .font(.largeTitle)
                        .foregroundStyle(.white.opacity(0.75))
                    Text(L10n.t("Unable to play video", "无法播放视频"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                    Text(mediaController.errorMessage ?? L10n.t("Playback failed.", "播放失败。"))
                        .font(.caption)
                        .foregroundStyle(.white.opacity(0.74))
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    HStack(spacing: 12) {
                        Button {
                            Haptics.light()
                            Task {
                                guard let store else { return }
                                await mediaController.loadMedia(preview: preview, target: target, store: store)
                            }
                        } label: {
                            Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 9)
                                .background(Color.white.opacity(0.18), in: Capsule())
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("file-preview-media-retry-button")

                        if canShareCurrentFile {
                            Button {
                                Haptics.light()
                                prepareShare()
                            } label: {
                                Label(L10n.t("Share", "分享"), systemImage: "square.and.arrow.up")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 9)
                                    .background(NousTheme.accent.opacity(0.85), in: Capsule())
                                    .contentShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .disabled(isPreparingMediaShare)
                        }
                    }
                }
                .padding(24)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-video-reader")
    }

    // MARK: - 4c. Native Audio Reader (Direct Range Streaming + E2EE Relay Chunked Fallback)

    private func audioReaderView(preview: FilePreviewResponse) -> some View {
        let scrubBinding = Binding<Double>(
            get: { mediaController.currentTimeSeconds },
            set: { newValue in
                mediaController.currentTimeSeconds = newValue
            }
        )

        return ScrollView {
            VStack(spacing: 18) {
                VStack(spacing: 12) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 20, style: .continuous)
                            .fill(NousTheme.accentSoft)
                            .frame(width: 76, height: 76)
                        Image(systemName: mediaController.isPlaying ? "waveform" : "music.note")
                            .font(.system(size: 32, weight: .semibold))
                            .foregroundStyle(NousTheme.accent)
                    }

                    Text(preview.name)
                        .font(.headline)
                        .foregroundStyle(NousTheme.inkPrimary)
                        .multilineTextAlignment(.center)
                        .lineLimit(2)

                    HStack(spacing: 8) {
                        Text(preview.mediaFileExtension.uppercased())
                            .font(.caption2.monospaced().weight(.bold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(NousTheme.accentSoft, in: Capsule())

                        if preview.size > 0 {
                            Text(Self.formattedBytes(preview.size))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(NousTheme.inkSecondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(NousTheme.surfaceElevated, in: Capsule())
                        }
                    }
                }

                if mediaController.player != nil {
                    VStack(spacing: 6) {
                        Slider(
                            value: scrubBinding,
                            in: 0...max(mediaController.durationSeconds, 1.0),
                            onEditingChanged: { editing in
                                mediaController.isScrubbing = editing
                                if !editing {
                                    mediaController.seek(to: mediaController.currentTimeSeconds)
                                }
                            }
                        )
                        .tint(NousTheme.accent)
                        .disabled(mediaController.durationSeconds <= 0)
                        .accessibilityIdentifier("file-preview-audio-scrubber")

                        HStack {
                            Text(Self.formatMediaTime(mediaController.currentTimeSeconds))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(NousTheme.inkSecondary)
                                .accessibilityIdentifier("file-preview-audio-current-time")
                            Spacer()
                            Text(
                                mediaController.durationSeconds > 0
                                    ? Self.formatMediaTime(mediaController.durationSeconds)
                                    : "--:--"
                            )
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkTertiary)
                            .accessibilityIdentifier("file-preview-audio-duration")
                        }
                    }

                    HStack(spacing: 14) {
                        Button {
                            Haptics.selection()
                            mediaController.cyclePlaybackRate()
                        } label: {
                            Text(mediaController.formattedPlaybackRate)
                                .font(.caption.monospacedDigit().weight(.bold))
                                .foregroundStyle(NousTheme.accent)
                                .frame(minWidth: 46, minHeight: 32)
                                .padding(.horizontal, 6)
                                .background(NousTheme.accentSoft, in: Capsule())
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Playback speed \(mediaController.formattedPlaybackRate)", "播放倍速 \(mediaController.formattedPlaybackRate)"))
                        .accessibilityIdentifier("file-preview-audio-rate-button")

                        Spacer(minLength: 4)

                        Button {
                            Haptics.light()
                            mediaController.skip(by: -15)
                        } label: {
                            Image(systemName: "gobackward.15")
                                .font(.title3.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .frame(width: 44, height: 44)
                                .background(NousTheme.surfaceElevated, in: Circle())
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Back 15 seconds", "后退 15 秒"))
                        .accessibilityIdentifier("file-preview-audio-skip-back")

                        Button {
                            Haptics.light()
                            mediaController.togglePlayPause()
                        } label: {
                            Image(systemName: mediaController.isPlaying ? "pause.fill" : "play.fill")
                                .font(.title2.weight(.bold))
                                .foregroundStyle(NousTheme.primaryButtonFg)
                                .offset(x: mediaController.isPlaying ? 0 : 1.5)
                                .frame(width: 58, height: 58)
                                .background(NousTheme.primaryButtonBg, in: Circle())
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(mediaController.isPlaying ? L10n.t("Pause", "暂停") : L10n.t("Play", "播放"))
                        .accessibilityIdentifier("file-preview-audio-play-pause")

                        Button {
                            Haptics.light()
                            mediaController.skip(by: 15)
                        } label: {
                            Image(systemName: "goforward.15")
                                .font(.title3.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .frame(width: 44, height: 44)
                                .background(NousTheme.surfaceElevated, in: Circle())
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Forward 15 seconds", "前进 15 秒"))
                        .accessibilityIdentifier("file-preview-audio-skip-forward")

                        Spacer(minLength: 4)

                        Color.clear
                            .frame(width: 52, height: 32)
                    }
                    .padding(.top, 4)
                } else if mediaController.isLoading {
                    VStack(spacing: 10) {
                        if let progress = mediaController.downloadProgress {
                            ProgressView(value: progress, total: 1.0)
                                .progressViewStyle(.linear)
                                .tint(NousTheme.accent)
                            HStack {
                                Text("\(Int(round(progress * 100)))%")
                                    .font(.caption.monospacedDigit().weight(.semibold))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Spacer()
                                if preview.size > 0 {
                                    let downloadedBytes = Int(Double(preview.size) * progress)
                                    Text("\(Self.formattedBytes(downloadedBytes)) / \(Self.formattedBytes(preview.size))")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(NousTheme.inkSecondary)
                                }
                            }
                        } else {
                            ProgressView()
                        }
                        if !mediaController.statusMessage.isEmpty {
                            Text(mediaController.statusMessage)
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .multilineTextAlignment(.center)
                        }
                    }
                    .padding(.top, 4)
                } else {
                    VStack(spacing: 12) {
                        Text(mediaController.errorMessage ?? L10n.t("Unable to play audio", "无法播放音频"))
                            .font(.subheadline)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .multilineTextAlignment(.center)

                        Button {
                            Haptics.light()
                            Task {
                                guard let store else { return }
                                await mediaController.loadMedia(preview: preview, target: target, store: store)
                            }
                        } label: {
                            Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.primaryButtonFg)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 9)
                                .background(NousTheme.primaryButtonBg, in: Capsule())
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("file-preview-media-retry-button")
                    }
                    .padding(.top, 4)
                }
            }
            .padding(24)
            .frame(maxWidth: 440)
            .calmCard()
            .padding(.horizontal, 20)
            .padding(.top, 32)
            .padding(.bottom, 96)
            .frame(maxWidth: .infinity)
        }
        .background(NousTheme.surface)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-audio-reader")
    }

    // MARK: - 5. Binary / Empty / Loading / Error States

    private var loadingSkeletonView: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                ProgressView()
                Text(L10n.t("Fetching document from node…", "正在从节点读取文档…"))
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            .padding(.bottom, 6)

            ForEach(0..<6, id: \.self) { idx in
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(NousTheme.surfaceElevated)
                    .frame(
                        maxWidth: idx == 0 ? 220 : (idx % 3 == 0 ? 280 : .infinity),
                        minHeight: idx == 0 ? 22 : 14,
                        maxHeight: idx == 0 ? 22 : 14
                    )
            }
            Spacer()
        }
        .padding(20)
        .frame(maxWidth: 740, alignment: .leading)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(NousTheme.canvas)
    }

    private var emptyFilePlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "doc")
                .font(.title)
                .foregroundStyle(NousTheme.inkTertiary)
            Text(L10n.t("Empty File", "空文件"))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
            Text(L10n.t("This file currently has no content.", "该文件当前为空。"))
                .font(.caption)
                .foregroundStyle(NousTheme.inkSecondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    }

    private func binaryUnsupportedCard(preview: FilePreviewResponse) -> some View {
        ScrollView {
            VStack(spacing: 14) {
                Image(systemName: "doc.zipper")
                    .font(.system(size: 36))
                    .foregroundStyle(NousTheme.accent)
                    .frame(width: 64, height: 64)
                    .background(NousTheme.accentSoft, in: RoundedRectangle(cornerRadius: 16, style: .continuous))

                Text(L10n.t("Binary File Preview Unavailable", "暂不支持预览此二进制文件"))
                    .font(.headline)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .multilineTextAlignment(.center)

                Text("\(preview.mimeType) · \(Self.formattedBytes(preview.size))")
                    .font(.caption.monospaced())
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(NousTheme.surfaceElevated, in: Capsule())

                HStack(spacing: 10) {
                    Button {
                        copyText(preview.path)
                        copiedPath = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copiedPath = false }
                    } label: {
                        Label(
                            copiedPath ? L10n.t("Copied", "已复制") : L10n.t("Copy Path", "复制路径"),
                            systemImage: copiedPath ? "checkmark" : "doc.on.doc"
                        )
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    if store != nil && target.isResolvable {
                        Button {
                            Haptics.medium()
                            Task { await openInDesktopVSCode() }
                        } label: {
                            Label(L10n.t("Open on Desktop", "在桌面打开"), systemImage: "macwindow")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.primaryButtonFg)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 9)
                                .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: 460)
            .calmCard()
            .padding(20)
            .frame(maxWidth: .infinity)
        }
        .background(NousTheme.surface)
    }

    private func friendlyErrorCard(error: FilePreviewError) -> some View {
        let info = Self.localizedErrorCopy(for: error)
        return ScrollView {
            VStack(spacing: 14) {
                Image(systemName: info.icon)
                    .font(.system(size: 34))
                    .foregroundStyle(info.tint)
                    .frame(width: 62, height: 62)
                    .background(info.tint.opacity(0.13), in: RoundedRectangle(cornerRadius: 16, style: .continuous))

                Text(info.title)
                    .font(.headline)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .multilineTextAlignment(.center)

                Text(info.detail)
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)

                Text(effectivePath)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 9, style: .continuous))

                VStack(spacing: 10) {
                    if error.code == .notAFile, let folderItem = resolvedBrowseFolderItem {
                        Button {
                            Haptics.light()
                            pushBrowseFolder(folderItem)
                        } label: {
                            Label(L10n.t("Browse Folder", "浏览目录"), systemImage: "folder.badge.magnifyingglass")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.primaryButtonFg)
                                .frame(maxWidth: .infinity)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 10)
                                .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("file-preview-browse-folder-button")
                    }

                    HStack(spacing: 10) {
                        Button {
                            Haptics.light()
                            reloadToken += 1
                        } label: {
                            let isPrimary = !(error.code == .notAFile && resolvedBrowseFolderItem != nil)
                            Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(isPrimary ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 9)
                                .background(
                                    isPrimary ? NousTheme.primaryButtonBg : NousTheme.surfaceElevated,
                                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("file-preview-retry-button")

                        Button {
                            copyText(effectivePath)
                            copiedPath = true
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copiedPath = false }
                        } label: {
                            Label(
                                copiedPath ? L10n.t("Copied", "已复制") : L10n.t("Copy Path", "复制路径"),
                                systemImage: copiedPath ? "checkmark" : "doc.on.doc"
                            )
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 9)
                            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(22)
            .frame(maxWidth: 460)
            .calmCard()
            .padding(20)
            .frame(maxWidth: .infinity)
        }
        .background(NousTheme.surface)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-error-card")
    }

    // MARK: - Networking & Actions

    private func loadPreview() async {
        mediaController.teardown()
        isPreparingMediaShare = false
        isLoading = true
        loadError = nil
        hasLoadedBinaryPayload = false
        binaryError = nil
        svgSourceText = nil
        svgShowSource = false
        isImageChromeHidden = false
        cachedCodeLines = []
        cachedHighlightedLines = []
        cachedMarkdownBlocks = []
        cachedHeadings = []
        #if canImport(UIKit)
        decodedImage = nil
        imagePixelSize = nil
        #endif
        #if canImport(PDFKit)
        pdfDocument = nil
        pdfCurrentPage = 1
        pdfPageCount = 0
        pdfFindSelections = []
        #endif

        guard let store else {
            isLoading = false
            loadError = FilePreviewError(
                code: .missingTarget,
                message: L10n.t("No active Hub connection available.", "当前无活跃 Hub 连接。")
            )
            return
        }
        guard target.isResolvable else {
            isLoading = false
            loadError = FilePreviewError(
                code: .missingTarget,
                message: L10n.t("No session or node context available for this file.", "缺少读取该文件所需的会话或节点上下文。")
            )
            return
        }

        do {
            let fetched = try await store.fetchFilePreview(target: target, path: resolvedPath)
            self.preview = fetched
            self.rebuildCodeAndMarkdownCaches()
            self.isLoading = false
            if fetched.kind == .image || fetched.kind == .pdf {
                await loadRawBinary(for: fetched, bypassCache: reloadToken > 0)
            } else if (fetched.kind == .video || fetched.kind == .audio) && (fetched.streamable || !fetched.tooLarge) {
                await mediaController.loadMedia(preview: fetched, target: target, store: store)
            }
        } catch let err as FilePreviewError {
            self.loadError = err
            self.isLoading = false
        } catch {
            self.loadError = FilePreviewError(code: .unknown, message: error.localizedDescription)
            self.isLoading = false
        }
    }

    private func loadRawBinary(for preview: FilePreviewResponse, bypassCache: Bool) async {
        guard let store else { return }
        isLoadingBinary = true
        binaryError = nil
        do {
            let data = try await store.fetchFileRawData(
                target: target,
                path: preview.path,
                bypassCache: bypassCache
            )
            if preview.kind == .pdf {
                #if canImport(PDFKit)
                let doc = PDFDocument(data: data)
                self.pdfDocument = doc
                self.pdfPageCount = doc?.pageCount ?? 0
                self.pdfCurrentPage = (doc?.pageCount ?? 0) > 0 ? 1 : 0
                self.hasLoadedBinaryPayload = (doc != nil)
                if doc == nil {
                    self.binaryError = L10n.t("Unable to parse PDF document.", "无法解析该 PDF 文档。")
                }
                #endif
            }
            #if canImport(UIKit)
            if preview.kind == .image {
                if SvgDiagramHelper.isSvgFile(mimeType: preview.mimeType, fileNameOrPath: preview.path) {
                    if let text = String(data: data, encoding: .utf8) ?? preview.content {
                        self.svgSourceText = text
                        self.hasLoadedBinaryPayload = true
                        await rerasterizeSvgPreview(svgText: text)
                    } else {
                        self.binaryError = L10n.t("Unable to decode UTF-8 SVG text.", "无法解码 UTF-8 SVG 文本。")
                    }
                } else {
                    let decoded = await Task.detached(priority: .userInitiated) { () -> (UIImage?, CGSize?) in
                        var naturalSize: CGSize? = nil
                        if let source = CGImageSourceCreateWithData(data as CFData, nil),
                           let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                           let w = props[kCGImagePropertyPixelWidth] as? CGFloat,
                           let h = props[kCGImagePropertyPixelHeight] as? CGFloat {
                            naturalSize = CGSize(width: w, height: h)
                        }
                        let img = ImageDownsampler.downsample(data: data, maxPixelSize: 2400)
                        return (img, naturalSize)
                    }.value
                    self.decodedImage = decoded.0
                    self.imagePixelSize = decoded.1
                    self.hasLoadedBinaryPayload = (decoded.0 != nil)
                    if decoded.0 == nil {
                        self.binaryError = L10n.t("Image format could not be decoded.", "无法解码该图片格式。")
                    }
                }
            }
            #endif
            self.isLoadingBinary = false
        } catch {
            self.binaryError = error.localizedDescription
            self.isLoadingBinary = false
        }
    }

    @MainActor
    private func rerasterizeSvgPreview(svgText: String) async {
        #if canImport(UIKit)
        do {
            let image = try await MermaidDiagramRenderer.shared.renderSvg(
                source: svgText,
                backdrop: svgBackdrop,
                theme: svgRenderTheme,
                targetWidth: 960
            )
            self.decodedImage = image
            let sanitized = SvgDiagramHelper.sanitizeSvgMarkup(svgText)
            if let w = sanitized.width, let h = sanitized.height {
                self.imagePixelSize = CGSize(width: w, height: h)
            } else {
                self.imagePixelSize = CGSize(
                    width: image.size.width * image.scale,
                    height: image.size.height * image.scale
                )
            }
            self.binaryError = nil
        } catch {
            self.binaryError = error.localizedDescription
        }
        #endif
    }

    private func openInDesktopVSCode() async {
        guard let store else { return }
        do {
            let res = try await store.openFileExternally(
                target: target,
                path: effectivePath,
                app: "vscode",
                line: ref.startLine
            )
            Haptics.success()
            withAnimation(.easeInOut(duration: 0.18)) {
                externalOpenMessage = res.opened
                    ? L10n.t("Opened in Desktop VS Code", "已在桌面 VS Code 中打开")
                    : (res.message ?? L10n.t("Sent open request to desktop node", "已向桌面节点发送打开请求"))
            }
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            withAnimation(.easeInOut(duration: 0.18)) {
                externalOpenMessage = nil
            }
        } catch {
            Haptics.error()
            withAnimation(.easeInOut(duration: 0.18)) {
                externalOpenMessage = error.localizedDescription
            }
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            withAnimation(.easeInOut(duration: 0.18)) {
                externalOpenMessage = nil
            }
        }
    }

    private var canShareCurrentFile: Bool {
        if isSvgPreview, let svgText = svgSourceText, !svgText.isEmpty { return true }
        if let content = preview?.content, !content.isEmpty { return true }
        if hasLoadedBinaryPayload { return true }
        if let p = preview, (p.kind == .video || p.kind == .audio) {
            return mediaController.tempFileURL != nil || mediaController.player != nil || p.streamable
        }
        return false
    }

    private func prepareShare() {
        let safeName = displayName
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
        let finalName = safeName.isEmpty ? "document.txt" : safeName
        let isMemoryOnly = (store?.activeHub?.storagePolicy == .memoryOnly)
        let mime = preview?.mimeType

        if let p = preview, (p.kind == .video || p.kind == .audio) {
            guard !isPreparingMediaShare else { return }
            if let existingURL = mediaController.tempFileURL,
               FileManager.default.fileExists(atPath: existingURL.path) {
                #if canImport(UIKit)
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: p.mimeType,
                    tempFileURL: existingURL,
                    tempDirURL: nil,
                    fallbackText: nil,
                    fallbackData: nil,
                    fallbackImage: nil
                )
                #else
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: p.mimeType,
                    tempFileURL: existingURL,
                    tempDirURL: nil,
                    fallbackText: nil,
                    fallbackData: nil
                )
                #endif
                return
            }
            guard let store else { return }
            isPreparingMediaShare = true
            let controller = mediaController
            let currentTarget = target
            Task { @MainActor in
                defer { isPreparingMediaShare = false }
                do {
                    let downloadedURL = try await store.downloadFilePreviewToTempURL(
                        target: currentTarget,
                        preview: p,
                        directory: FileMediaPlaybackController.playbackTempDirectory()
                    )
                    guard controller.registerDownloadedTempFile(downloadedURL) else { return }
                    #if canImport(UIKit)
                    shareItem = ShareableFileItem(
                        subject: finalName,
                        mimeType: p.mimeType,
                        tempFileURL: downloadedURL,
                        tempDirURL: nil,
                        fallbackText: nil,
                        fallbackData: nil,
                        fallbackImage: nil
                    )
                    #else
                    shareItem = ShareableFileItem(
                        subject: finalName,
                        mimeType: p.mimeType,
                        tempFileURL: downloadedURL,
                        tempDirURL: nil,
                        fallbackText: nil,
                        fallbackData: nil
                    )
                    #endif
                } catch {
                    Haptics.error()
                }
            }
            return
        }

        if let content = (isSvgPreview ? (svgSourceText ?? preview?.content) : preview?.content),
           preview?.kind != .image || isSvgPreview {
            if isMemoryOnly {
                #if canImport(UIKit)
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: mime,
                    tempFileURL: nil,
                    tempDirURL: nil,
                    fallbackText: content,
                    fallbackData: Data(content.utf8),
                    fallbackImage: isSvgPreview ? decodedImage : nil
                )
                #else
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: mime,
                    tempFileURL: nil,
                    tempDirURL: nil,
                    fallbackText: content,
                    fallbackData: Data(content.utf8)
                )
                #endif
            } else {
                let data = Data(content.utf8)
                let created = writeTempShareFile(data: data, filename: finalName)
                if let dir = created?.dir {
                    createdShareTempDirs.append(dir)
                }
                #if canImport(UIKit)
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: mime,
                    tempFileURL: created?.file,
                    tempDirURL: created?.dir,
                    fallbackText: content,
                    fallbackData: nil,
                    fallbackImage: nil
                )
                #else
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: mime,
                    tempFileURL: created?.file,
                    tempDirURL: created?.dir,
                    fallbackText: content,
                    fallbackData: nil
                )
                #endif
            }
            return
        }

        // Fetch binary share payload on-demand from MultiHubStore.fileRawCache (or network if evicted)
        guard hasLoadedBinaryPayload, let store, let p = preview else { return }
        Task { @MainActor in
            let data = try? await store.fetchFileRawData(target: target, path: p.path, bypassCache: false)
            if isMemoryOnly {
                #if canImport(UIKit)
                let img = (p.kind == .image) ? (decodedImage ?? data.flatMap { UIImage(data: $0) }) : nil
                guard data != nil || img != nil else { return }
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: p.mimeType,
                    tempFileURL: nil,
                    tempDirURL: nil,
                    fallbackText: isSvgPreview ? svgSourceText : nil,
                    fallbackData: data,
                    fallbackImage: img
                )
                #else
                guard let data else { return }
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: p.mimeType,
                    tempFileURL: nil,
                    tempDirURL: nil,
                    fallbackText: isSvgPreview ? svgSourceText : nil,
                    fallbackData: data
                )
                #endif
            } else {
                guard let data else { return }
                let created = writeTempShareFile(data: data, filename: finalName)
                if let dir = created?.dir {
                    createdShareTempDirs.append(dir)
                }
                #if canImport(UIKit)
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: p.mimeType,
                    tempFileURL: created?.file,
                    tempDirURL: created?.dir,
                    fallbackText: nil,
                    fallbackData: data,
                    fallbackImage: decodedImage
                )
                #else
                shareItem = ShareableFileItem(
                    subject: finalName,
                    mimeType: p.mimeType,
                    tempFileURL: created?.file,
                    tempDirURL: created?.dir,
                    fallbackText: nil,
                    fallbackData: data
                )
                #endif
            }
        }
    }

    private func writeTempShareFile(data: Data, filename: String) -> (dir: URL, file: URL)? {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-share-\(UUID().uuidString.prefix(8))", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let fileURL = dir.appendingPathComponent(filename)
            try data.write(to: fileURL, options: .atomic)
            return (dir, fileURL)
        } catch {
            try? FileManager.default.removeItem(at: dir)
            return nil
        }
    }

    private func cleanupShareTempDir(_ dir: URL) {
        try? FileManager.default.removeItem(at: dir)
        createdShareTempDirs.removeAll(where: { $0 == dir })
    }

    private func cleanupAllShareTempDirs() {
        let dirs = createdShareTempDirs
        createdShareTempDirs.removeAll()
        for dir in dirs {
            try? FileManager.default.removeItem(at: dir)
        }
    }

    private func copyText(_ text: String) {
        Haptics.light()
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #endif
    }

    // MARK: - Formatting & Helpers

    private static func formattedBytes(_ bytes: Int) -> String {
        if bytes >= 1_048_576 {
            return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
        }
        if bytes >= 1024 {
            return String(format: "%.1f KB", Double(bytes) / 1024.0)
        }
        return "\(bytes) B"
    }

    private static func formatMediaTime(_ seconds: Double) -> String {
        guard seconds.isFinite && seconds > 0 else { return "0:00" }
        let total = Int(seconds.rounded(.down))
        let hours = total / 3600
        let mins = (total % 3600) / 60
        let secs = total % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, mins, secs)
        }
        return String(format: "%d:%02d", mins, secs)
    }

    private static func blockPlainText(_ block: MarkdownBlock) -> String {
        switch block.kind {
        case .heading(_, let text), .paragraph(let text), .blockquote(let text):
            return text
        case .blockquoteBlocks(let inner), .callout(_, let inner):
            return inner.map(blockPlainText).joined(separator: "\n")
        case .list(let items):
            return items.map { $0.text + "\n" + $0.nestedBlocks.map(blockPlainText).joined(separator: "\n") }.joined(separator: "\n")
        case .table(let headers, _, let rows):
            return (headers + rows.flatMap { $0 }).joined(separator: " ")
        case .codeBlock(_, let code):
            return code
        case .inlineVisual(let title, let html):
            return "\(title)\n\(html)"
        case .details(let summary, let inner):
            return summary + "\n" + inner.map(blockPlainText).joined(separator: "\n")
        case .outboundDraft(let draft):
            return [draft.subject, draft.body].compactMap { $0 }.joined(separator: "\n")
        case .thematicBreak:
            return ""
        }
    }

    private static func localizedErrorCopy(
        for error: FilePreviewError
    ) -> (icon: String, tint: Color, title: String, detail: String) {
        switch error.code {
        case .nodeOffline:
            return (
                "wifi.slash",
                NousTheme.warn,
                L10n.t("Node Offline", "节点已离线"),
                L10n.t(
                    "The machine hosting this file is currently offline. Bring the node online and tap Retry.",
                    "存放该文件的节点当前离线。待节点恢复在线后点击重试即可读取。"
                )
            )
        case .fileNotFound, .sessionNotFound, .nodeNotFound:
            return (
                "doc.questionmark",
                NousTheme.inkSecondary,
                L10n.t("File Not Found", "未找到文件"),
                L10n.t(
                    "The file may have been moved, renamed, or deleted from the workspace.",
                    "该文件可能已被移动、重命名或从工作区删除。"
                )
            )
        case .pathOutsideAllowedRoots:
            return (
                "lock.shield",
                NousTheme.warn,
                L10n.t("Outside Allowed Workspace", "路径超出允许范围"),
                L10n.t(
                    "Access to this path is restricted by the node's allowedRoots security policy.",
                    "受节点 allowedRoots 安全策略限制，无法预览工作区以外的文件。"
                )
            )
        case .sensitiveFileBlocked:
            return (
                "hand.raised.fill",
                NousTheme.danger,
                L10n.t("Sensitive File Blocked", "敏感文件已拦截"),
                L10n.t(
                    "Secrets, credentials, and internal .git metadata are protected and cannot be previewed.",
                    "凭据、密钥及 .git 内部元数据受安全策略保护，禁止预览。"
                )
            )
        case .fileTooLarge:
            return (
                "externaldrive.badge.exclamationmark",
                NousTheme.warn,
                L10n.t("File Too Large", "文件过大"),
                error.message
            )
        case .notAFile:
            return (
                "folder",
                NousTheme.accent,
                L10n.t("Not a Regular File", "不是常规文件"),
                L10n.t(
                    "This path points to a directory rather than a previewable file.",
                    "该路径指向目录而非可预览文件。"
                )
            )
        default:
            return (
                "exclamationmark.triangle",
                NousTheme.warn,
                L10n.t("Unable to Preview File", "无法预览文件"),
                error.message
            )
        }
    }
}

// MARK: - Dual-Track Media Playback Controller (Direct Range Streaming + E2EE Relay 2 MiB Chunked Fallback)

@MainActor
@Observable
private final class FileMediaPlaybackController {
    var player: AVPlayer? = nil
    var isLoading = false
    var statusMessage: String = ""
    var downloadProgress: Double? = nil
    var errorMessage: String? = nil
    var tempFileURL: URL? = nil

    var isPlaying = false
    var currentTimeSeconds: Double = 0
    var durationSeconds: Double = 0
    var isScrubbing = false
    var playbackRate: Float = 1.0

    @ObservationIgnored private var timeObserver: Any? = nil
    @ObservationIgnored private nonisolated(unsafe) var endObserver: NSObjectProtocol? = nil
    @ObservationIgnored private var loadGeneration: Int = 0
    @ObservationIgnored private var isTornDown: Bool = false

    static let supportedPlaybackRates: [Float] = [1.0, 1.25, 1.5, 2.0]

    deinit {
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
    }

    var formattedPlaybackRate: String {
        if abs(playbackRate - 1.0) < 0.01 { return "1x" }
        if abs(playbackRate - 1.25) < 0.01 { return "1.25x" }
        if abs(playbackRate - 1.5) < 0.01 { return "1.5x" }
        if abs(playbackRate - 2.0) < 0.01 { return "2x" }
        return String(format: "%.2gx", playbackRate)
    }

    static func playbackTempDirectory() -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-file-media-playback", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    @discardableResult
    func registerDownloadedTempFile(_ url: URL) -> Bool {
        if isTornDown {
            cleanupTempFile(url)
            return false
        }
        if let previous = tempFileURL, previous != url {
            cleanupTempFile(previous)
        }
        tempFileURL = url
        return true
    }

    func cleanupTempFile(_ url: URL) {
        let root = Self.playbackTempDirectory().standardizedFileURL.path
        guard url.standardizedFileURL.path.hasPrefix(root) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    func teardown() {
        loadGeneration &+= 1
        isTornDown = true
        if let player {
            player.pause()
            if let timeObserver {
                player.removeTimeObserver(timeObserver)
                self.timeObserver = nil
            }
        } else {
            self.timeObserver = nil
        }
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
            self.endObserver = nil
        }
        player = nil
        isPlaying = false
        currentTimeSeconds = 0
        durationSeconds = 0
        isScrubbing = false
        playbackRate = 1.0
        downloadProgress = nil
        errorMessage = nil
        statusMessage = ""
        isLoading = false
        if let url = tempFileURL {
            cleanupTempFile(url)
            tempFileURL = nil
        }
    }

    func loadMedia(
        preview: FilePreviewResponse,
        target: FilePreviewTarget,
        store: MultiHubStore
    ) async {
        teardown()
        isTornDown = false
        let generation = loadGeneration
        isLoading = true
        errorMessage = nil
        downloadProgress = nil

        let isAudio = (preview.kind == .audio)
        let isRelay = (store.connectionStatus.badge == .e2eeRelay)

        // Track 1: Direct LAN/VPN fast path via short-lived mediaToken URL + AVURLAsset byte-range streaming.
        if !isRelay && preview.streamable {
            statusMessage = isAudio
                ? L10n.t("Loading audio stream…", "正在加载音频流…")
                : L10n.t("Loading video stream…", "正在加载视频流…")

            var playableAsset = await loadDirectPlayableAsset(for: preview, store: store)
            guard !Task.isCancelled, loadGeneration == generation else { return }
            if playableAsset == nil {
                // Refresh preview metadata once to mint a fresh mediaToken before falling back.
                if let refreshed = try? await store.fetchFilePreview(target: target, path: preview.path),
                   !Task.isCancelled, loadGeneration == generation {
                    playableAsset = await loadDirectPlayableAsset(for: refreshed, store: store)
                }
            }

            guard !Task.isCancelled, loadGeneration == generation else { return }
            if let remoteAsset = playableAsset {
                let loadedDuration = (try? await remoteAsset.load(.duration))?.seconds ?? 0
                guard !Task.isCancelled, loadGeneration == generation else { return }
                attachPlayer(asset: remoteAsset, knownDuration: loadedDuration, autoPlay: true)
                return
            }
        }

        guard !Task.isCancelled, loadGeneration == generation else { return }

        // Track 2: E2EE Relay (or Direct fallback) — 2 MiB Range-chunked download into scoped temp file.
        statusMessage = isRelay
            ? (isAudio
                ? L10n.t("Downloading audio over E2EE Relay…", "正在通过加密中继下载音频…")
                : L10n.t("Downloading video over E2EE Relay…", "正在通过加密中继下载视频…"))
            : (isAudio
                ? L10n.t("Downloading audio…", "正在下载音频…")
                : L10n.t("Downloading video…", "正在下载视频…"))
        downloadProgress = 0.0

        do {
            let progressCallback = Self.makeProgressCallback(controller: self, generation: generation)
            let fileURL = try await store.downloadFilePreviewToTempURL(
                target: target,
                preview: preview,
                directory: Self.playbackTempDirectory(),
                onProgress: progressCallback
            )
            guard !Task.isCancelled, loadGeneration == generation else {
                cleanupTempFile(fileURL)
                return
            }
            guard registerDownloadedTempFile(fileURL) else { return }

            let localAsset = AVURLAsset(url: fileURL)
            let isPlayable = (try? await localAsset.load(.isPlayable)) ?? true
            guard !Task.isCancelled, loadGeneration == generation else { return }
            guard isPlayable else {
                isLoading = false
                downloadProgress = nil
                errorMessage = L10n.t(
                    "This media format (\(preview.mediaFileExtension.uppercased())) cannot be played natively on iOS. You can share or open it in another app.",
                    "iOS 原生播放器暂不支持此媒体格式（\(preview.mediaFileExtension.uppercased())），你可以分享或使用其他应用打开。"
                )
                return
            }
            let loadedDuration = (try? await localAsset.load(.duration))?.seconds ?? 0
            guard !Task.isCancelled, loadGeneration == generation else { return }
            attachPlayer(asset: localAsset, knownDuration: loadedDuration, autoPlay: true)
        } catch is CancellationError {
            return
        } catch {
            guard loadGeneration == generation else { return }
            isLoading = false
            downloadProgress = nil
            errorMessage = error.localizedDescription
        }
    }

    private func loadDirectPlayableAsset(
        for candidate: FilePreviewResponse,
        store: MultiHubStore
    ) async -> AVURLAsset? {
        guard let directURL = await store.resolveDirectFileStreamUrl(for: candidate) else {
            return nil
        }
        if Task.isCancelled { return nil }
        let remoteAsset = AVURLAsset(url: directURL)
        if let playable = try? await remoteAsset.load(.isPlayable), playable {
            return remoteAsset
        }
        return nil
    }

    private func attachPlayer(asset: AVURLAsset, knownDuration: Double, autoPlay: Bool) {
        #if os(iOS)
        let audioSession = AVAudioSession.sharedInstance()
        try? audioSession.setCategory(.playback, mode: .default)
        try? audioSession.setActive(true)
        #endif

        let item = AVPlayerItem(asset: asset)
        let avPlayer = AVPlayer(playerItem: item)
        self.player = avPlayer
        self.currentTimeSeconds = 0
        self.durationSeconds = (knownDuration.isFinite && knownDuration > 0) ? knownDuration : 0
        self.playbackRate = 1.0

        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        self.timeObserver = Self.addPeriodicTimeObserver(
            to: avPlayer,
            interval: interval,
            controller: self
        )

        self.endObserver = Self.addPlaybackEndedObserver(
            for: item,
            controller: self
        )

        self.isLoading = false
        self.downloadProgress = nil
        if autoPlay {
            avPlayer.playImmediately(atRate: playbackRate)
            self.isPlaying = true
        } else {
            self.isPlaying = false
        }
    }

    private func handlePeriodicTimeUpdate(_ seconds: Double) {
        guard let player else { return }
        if !isScrubbing, seconds.isFinite, seconds >= 0 {
            currentTimeSeconds = seconds
        }
        if let itemDuration = player.currentItem?.duration.seconds,
           itemDuration.isFinite, itemDuration > 0 {
            durationSeconds = itemDuration
        }
        isPlaying = (player.timeControlStatus == .playing || player.rate > 0)
    }

    private func handlePlaybackEnded() {
        isPlaying = false
        if durationSeconds > 0 {
            currentTimeSeconds = durationSeconds
        }
    }

    private nonisolated static func makeProgressCallback(
        controller: FileMediaPlaybackController,
        generation: Int
    ) -> @Sendable (Double) -> Void {
        return { [weak controller] progress in
            Task { @MainActor [weak controller] in
                guard let controller, controller.loadGeneration == generation else { return }
                controller.downloadProgress = progress
            }
        }
    }

    private nonisolated static func addPeriodicTimeObserver(
        to player: AVPlayer,
        interval: CMTime,
        controller: FileMediaPlaybackController
    ) -> Any {
        player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak controller] time in
            let seconds = time.seconds
            Task { @MainActor [weak controller] in
                controller?.handlePeriodicTimeUpdate(seconds)
            }
        }
    }

    private nonisolated static func addPlaybackEndedObserver(
        for item: AVPlayerItem,
        controller: FileMediaPlaybackController
    ) -> NSObjectProtocol {
        NotificationCenter.default.addObserver(
            forName: AVPlayerItem.didPlayToEndTimeNotification,
            object: item,
            queue: .main
        ) { [weak controller] _ in
            Task { @MainActor [weak controller] in
                controller?.handlePlaybackEnded()
            }
        }
    }

    func togglePlayPause() {
        guard let player else { return }
        if isPlaying {
            player.pause()
            isPlaying = false
        } else {
            if durationSeconds > 0, currentTimeSeconds >= durationSeconds - 0.15 {
                player.seek(to: .zero)
                currentTimeSeconds = 0
            }
            player.playImmediately(atRate: playbackRate)
            isPlaying = true
        }
    }

    func skip(by deltaSeconds: Double) {
        let maxDuration = durationSeconds > 0 ? durationSeconds : max(currentTimeSeconds + deltaSeconds, 0)
        let targetSeconds = min(max(0, currentTimeSeconds + deltaSeconds), maxDuration)
        seek(to: targetSeconds)
    }

    func seek(to seconds: Double) {
        guard let player else { return }
        let clamped = max(0, durationSeconds > 0 ? min(seconds, durationSeconds) : seconds)
        currentTimeSeconds = clamped
        let cmTime = CMTime(seconds: clamped, preferredTimescale: 600)
        player.seek(to: cmTime, toleranceBefore: .zero, toleranceAfter: .zero)
    }

    func cyclePlaybackRate() {
        let rates = Self.supportedPlaybackRates
        if let idx = rates.firstIndex(where: { abs($0 - playbackRate) < 0.01 }) {
            playbackRate = rates[(idx + 1) % rates.count]
        } else {
            playbackRate = 1.0
        }
        if isPlaying, let player {
            player.rate = playbackRate
        }
    }
}

// MARK: - Document Outline (TOC) Sheet

private struct DocumentOutlineSheet: View {
    let headings: [MarkdownHeadingEntry]
    let onSelect: (MarkdownHeadingEntry) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(headings) { entry in
                    Button {
                        Haptics.selection()
                        onSelect(entry)
                    } label: {
                        HStack(spacing: 10) {
                            Text("H\(entry.level)")
                                .font(.caption2.monospaced().weight(.bold))
                                .foregroundStyle(entry.level <= 2 ? NousTheme.accent : NousTheme.inkTertiary)
                                .frame(width: 24, alignment: .leading)

                            Text(entry.title)
                                .font(entry.level == 1 ? .subheadline.weight(.bold) : (entry.level == 2 ? .subheadline.weight(.semibold) : .footnote))
                                .foregroundStyle(entry.level <= 2 ? NousTheme.inkPrimary : NousTheme.inkSecondary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)

                            Spacer(minLength: 4)

                            Image(systemName: "arrow.turn.down.right")
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                        .padding(.leading, CGFloat(max(0, entry.level - 1)) * 12)
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("file-preview-toc-item-\(entry.id)")
                }
            }
            .listStyle(.insetGrouped)
            .nousGroupedFormStyle()
            .navigationTitle(L10n.t("Document Outline", "文档目录"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                        .accessibilityIdentifier("file-preview-toc-done")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-toc-sheet")
    }
}

// MARK: - iOS 18+ Scroll Reading Progress Modifier

private struct ReadingScrollProgressModifier: ViewModifier {
    @Binding var progress: Double
    @Binding var isVisible: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: Double.self) { geo in
                let maxOffset = geo.contentSize.height - geo.containerSize.height
                guard maxOffset > 60 else { return -1 }
                let offset = geo.contentOffset.y + geo.contentInsets.top
                return min(1, max(0, offset / maxOffset))
            } action: { _, next in
                if next < 0 {
                    isVisible = false
                    progress = 0
                } else {
                    isVisible = true
                    progress = next
                }
            }
        } else {
            content
        }
    }
}

// MARK: - Native UIScrollView-Backed Zoomable Image Canvas

#if canImport(UIKit)
private final class ZoomableImageContainerScrollView: UIScrollView {
    let imageView = UIImageView()
    private var lastLayoutBounds: CGSize = .zero

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        bouncesZoom = true
        decelerationRate = .fast
        minimumZoomScale = 1.0
        maximumZoomScale = 6.0
        contentInsetAdjustmentBehavior = .never

        imageView.contentMode = .scaleAspectFit
        imageView.isUserInteractionEnabled = true
        addSubview(imageView)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func setImage(_ image: UIImage) {
        imageView.image = image
        lastLayoutBounds = .zero
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 0, bounds.height > 0 else { return }
        if lastLayoutBounds != bounds.size {
            lastLayoutBounds = bounds.size
            fitImageToBounds()
        } else {
            centerImageView()
        }
    }

    func fitImageToBounds() {
        guard let image = imageView.image, image.size.width > 0, image.size.height > 0 else { return }
        zoomScale = 1.0
        let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
        let fitted = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        imageView.frame = CGRect(origin: .zero, size: fitted)
        contentSize = fitted
        centerImageView()
    }

    func centerImageView() {
        let horizontalInset = max(0, (bounds.width - contentSize.width) * 0.5)
        let verticalInset = max(0, (bounds.height - contentSize.height) * 0.5)
        contentInset = UIEdgeInsets(
            top: verticalInset,
            left: horizontalInset,
            bottom: verticalInset,
            right: horizontalInset
        )
    }
}

private struct ZoomableScrollImageView: UIViewRepresentable {
    let image: UIImage
    var onSingleTap: (() -> Void)? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(onSingleTap: onSingleTap)
    }

    func makeUIView(context: Context) -> ZoomableImageContainerScrollView {
        let scrollView = ZoomableImageContainerScrollView()
        scrollView.delegate = context.coordinator
        scrollView.setImage(image)

        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        scrollView.addGestureRecognizer(doubleTap)

        let singleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleSingleTap(_:)))
        singleTap.numberOfTapsRequired = 1
        singleTap.require(toFail: doubleTap)
        scrollView.addGestureRecognizer(singleTap)

        return scrollView
    }

    func updateUIView(_ uiView: ZoomableImageContainerScrollView, context: Context) {
        context.coordinator.onSingleTap = onSingleTap
        if uiView.imageView.image !== image {
            uiView.setImage(image)
        }
    }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        var onSingleTap: (() -> Void)?

        init(onSingleTap: (() -> Void)?) {
            self.onSingleTap = onSingleTap
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            (scrollView as? ZoomableImageContainerScrollView)?.imageView
        }

        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            (scrollView as? ZoomableImageContainerScrollView)?.centerImageView()
        }

        @objc func handleSingleTap(_ gesture: UITapGestureRecognizer) {
            onSingleTap?()
        }

        @objc func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
            guard let scrollView = gesture.view as? ZoomableImageContainerScrollView else { return }
            Haptics.light()
            if scrollView.zoomScale > 1.15 {
                scrollView.setZoomScale(1.0, animated: true)
            } else {
                let targetScale: CGFloat = 2.6
                let tapPoint = gesture.location(in: scrollView.imageView)
                let width = scrollView.bounds.width / targetScale
                let height = scrollView.bounds.height / targetScale
                let zoomRect = CGRect(
                    x: tapPoint.x - width * 0.5,
                    y: tapPoint.y - height * 0.5,
                    width: width,
                    height: height
                )
                scrollView.zoom(to: zoomRect, animated: true)
            }
        }
    }
}
#endif

// MARK: - Native PDFKit Representable (Page Tracking, Search Highlight & Adaptive Obsidian Surface)

#if canImport(PDFKit) && canImport(UIKit)
private struct PDFKitDocumentRepresentable: UIViewRepresentable {
    let document: PDFDocument
    let colorScheme: ColorScheme
    let highlightedSelections: [PDFSelection]
    let activeSelectionIndex: Int
    let findScrollTrigger: Int
    let onPageChanged: (Int, Int) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPageChanged: onPageChanged)
    }

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.displaysPageBreaks = true
        view.backgroundColor = resolvedSurfaceUIColor(for: colorScheme)
        view.document = document
        context.coordinator.attach(to: view)
        return view
    }

    func updateUIView(_ uiView: PDFView, context: Context) {
        context.coordinator.onPageChanged = onPageChanged
        uiView.backgroundColor = resolvedSurfaceUIColor(for: colorScheme)
        if uiView.document !== document {
            uiView.document = document
            context.coordinator.reportCurrentPage(for: uiView)
        }

        // Update PDFKit text search highlights & jump to active selection when query/step changes
        let selectionKey = "\(highlightedSelections.count)|\(activeSelectionIndex)|\(findScrollTrigger)"
        if context.coordinator.lastSelectionKey != selectionKey {
            context.coordinator.lastSelectionKey = selectionKey
            for sel in highlightedSelections {
                sel.color = UIColor.systemYellow.withAlphaComponent(0.38)
            }
            uiView.highlightedSelections = highlightedSelections
            if !highlightedSelections.isEmpty {
                let idx = min(max(0, activeSelectionIndex), highlightedSelections.count - 1)
                let active = highlightedSelections[idx]
                uiView.setCurrentSelection(active, animate: true)
                uiView.go(to: active)
            } else {
                uiView.clearSelection()
            }
        }
    }

    static func dismantleUIView(_ uiView: PDFView, coordinator: Coordinator) {
        coordinator.detach()
    }

    private func resolvedSurfaceUIColor(for scheme: ColorScheme) -> UIColor {
        let hex: UInt32 = scheme == .dark ? NousThemeTokens.surface.dark : NousThemeTokens.surface.light
        return UIColor(
            red: CGFloat((hex >> 16) & 0xFF) / 255.0,
            green: CGFloat((hex >> 8) & 0xFF) / 255.0,
            blue: CGFloat(hex & 0xFF) / 255.0,
            alpha: 1.0
        )
    }

    @MainActor
    final class Coordinator: NSObject {
        var onPageChanged: (Int, Int) -> Void
        var lastSelectionKey: String = ""
        private nonisolated(unsafe) var observer: NSObjectProtocol?

        init(onPageChanged: @escaping (Int, Int) -> Void) {
            self.onPageChanged = onPageChanged
        }

        deinit {
            if let observer {
                NotificationCenter.default.removeObserver(observer)
            }
        }

        func detach() {
            if let observer {
                NotificationCenter.default.removeObserver(observer)
                self.observer = nil
            }
        }

        func attach(to pdfView: PDFView) {
            if let observer {
                NotificationCenter.default.removeObserver(observer)
            }
            observer = NotificationCenter.default.addObserver(
                forName: .PDFViewPageChanged,
                object: pdfView,
                queue: .main
            ) { [weak self, weak pdfView] _ in
                Task { @MainActor [weak self, weak pdfView] in
                    guard let self, let pdfView else { return }
                    self.reportCurrentPage(for: pdfView)
                }
            }
            reportCurrentPage(for: pdfView)
        }

        func reportCurrentPage(for pdfView: PDFView) {
            guard let doc = pdfView.document, doc.pageCount > 0 else {
                onPageChanged(0, 0)
                return
            }
            let currentIdx: Int
            if let page = pdfView.currentPage {
                currentIdx = doc.index(for: page) + 1
            } else {
                currentIdx = 1
            }
            onPageChanged(max(1, min(doc.pageCount, currentIdx)), doc.pageCount)
        }
    }
}
#endif

// MARK: - Activity Share Sheet with Proper Type & Filename Support (including Memory-Only Mode)

#if canImport(UIKit)
private final class MemoryOnlyFileActivityItemSource: NSObject, UIActivityItemSource {
    let filename: String
    let mimeType: String?
    let image: UIImage?
    let data: Data?
    let text: String?

    init(filename: String, mimeType: String?, image: UIImage?, data: Data?, text: String?) {
        self.filename = filename
        self.mimeType = mimeType
        self.image = image
        self.data = data
        self.text = text
    }

    private var resolvedUTType: UTType {
        let ext = (filename as NSString).pathExtension.lowercased()
        if !ext.isEmpty, let byExt = UTType(filenameExtension: ext) {
            return byExt
        }
        if let mimeType, let byMime = UTType(mimeType: mimeType) {
            return byMime
        }
        if image != nil { return .png }
        if text != nil { return .plainText }
        return .data
    }

    func activityViewControllerPlaceholderItem(_ activityViewController: UIActivityViewController) -> Any {
        if let image { return image }
        if let text { return text }
        return data ?? filename
    }

    func activityViewController(
        _ activityViewController: UIActivityViewController,
        itemForActivityType activityType: UIActivity.ActivityType?
    ) -> Any? {
        if let image {
            // For AirDrop / Files / Save Image, UIImage gives full image preview + clean export without temp files
            if let data, activityType == .airDrop {
                return data
            }
            return image
        }
        if let text { return text }
        return data
    }

    func activityViewController(
        _ activityViewController: UIActivityViewController,
        subjectForActivityType activityType: UIActivity.ActivityType?
    ) -> String {
        filename
    }

    func activityViewController(
        _ activityViewController: UIActivityViewController,
        dataTypeIdentifierForActivityType activityType: UIActivity.ActivityType?
    ) -> String {
        resolvedUTType.identifier
    }
}

private struct FilePreviewActivityShareSheet: UIViewControllerRepresentable {
    let item: ShareableFileItem
    var onComplete: (() -> Void)? = nil

    func makeUIViewController(context: Context) -> UIActivityViewController {
        var activityItems: [Any] = []
        if let url = item.tempFileURL {
            activityItems.append(url)
        } else {
            activityItems.append(
                MemoryOnlyFileActivityItemSource(
                    filename: item.subject,
                    mimeType: item.mimeType,
                    image: item.fallbackImage,
                    data: item.fallbackData,
                    text: item.fallbackText
                )
            )
        }
        let vc = UIActivityViewController(activityItems: activityItems, applicationActivities: nil)
        vc.setValue(item.subject, forKey: "subject")
        let completion = onComplete
        vc.completionWithItemsHandler = { _, _, _, _ in
            completion?()
        }
        return vc
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
#else
private struct FilePreviewActivityShareSheet: View {
    let item: ShareableFileItem
    var onComplete: (() -> Void)? = nil
    var body: some View {
        Text(item.fallbackText ?? item.subject)
    }
}
#endif
