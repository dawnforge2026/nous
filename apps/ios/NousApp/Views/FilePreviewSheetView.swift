import ImageIO
import NousCore
import SwiftUI
#if canImport(PDFKit)
import PDFKit
#endif
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Navigation Item & Reader Font Scale

private struct FilePreviewNavItem: Hashable, Sendable {
    let ref: ClickableFileRef
    let target: FilePreviewTarget
    let resolvedPath: String
}

private struct FilePreviewFolderNavItem: Hashable, Sendable {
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
    let tempFileURL: URL?
    let tempDirURL: URL?
    let fallbackText: String?
    let fallbackData: Data?
}

// MARK: - Root File Preview Sheet

/// Reading-first Mobile File & Markdown Previewer supporting Markdown (with GitHub Callouts,
/// TOC Outline, Find-in-Document, Font Scale, and nested doc-to-doc navigation),
/// virtualized line-numbered syntax-highlighted code, zoomable images, native PDFKit,
/// and friendly binary/error states over Direct LAN and E2EE Relay.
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

// MARK: - Document Reader Screen (Reusable for Root & Nested Push)

private struct FilePreviewDocumentScreen: View {
    var store: MultiHubStore?
    let ref: ClickableFileRef
    let resolvedPath: String
    let target: FilePreviewTarget
    let isRoot: Bool
    let onPushNested: (FilePreviewNavItem) -> Void
    let onBrowseFolder: (FilePreviewFolderNavItem) -> Void

    @Environment(\.dismiss) private var dismiss
    @AppStorage("nous.ios.reader.fontScale") private var storedFontScale: Double = 1.0

    @State private var preview: FilePreviewResponse? = nil
    @State private var loadError: FilePreviewError? = nil
    @State private var isLoading = true
    @State private var reloadToken = 0

    // Markdown & Code reader modes
    @State private var showRawSource = false
    @State private var wrapCodeLines = false
    @State private var showOutlineSheet = false
    @State private var pendingScrollHeadingId: Int? = nil

    // Reading progress (0...1 on iOS 18+)
    @State private var readingProgress: Double = 0
    @State private var showReadingProgress = false

    // Find in Document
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
        case .pdf:
            parts.append("PDF")
        case .binary:
            parts.append(L10n.t("Binary", "二进制"))
        }
        if p.size > 0 {
            parts.append(Self.formattedBytes(p.size))
        }
        if let lc = p.lineCount, lc > 0 {
            parts.append(L10n.t("\(lc) lines", "\(lc) 行"))
        } else if p.kind == .markdown || p.kind == .text, let content = p.content, !content.isEmpty {
            let count = content.components(separatedBy: "\n").count
            parts.append(L10n.t("\(count) lines", "\(count) 行"))
        }
        return parts.joined(separator: " · ")
    }

    // Find match targets: block IDs in rendered markdown mode, 1-indexed line numbers in code/raw mode
    private var markdownFindMatchBlockIds: [Int] {
        let q = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isFindBarPresented, !q.isEmpty, isMarkdownRendered else { return [] }
        return parsedMarkdownBlocks.compactMap { block in
            Self.blockPlainText(block).localizedCaseInsensitiveContains(q) ? block.id : nil
        }
    }

    private var codeFindMatchLines: [Int] {
        let q = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isFindBarPresented, !q.isEmpty, !isMarkdownRendered else { return [] }
        var matches: [Int] = []
        for (idx, line) in codeLines.enumerated() where line.localizedCaseInsensitiveContains(q) {
            matches.append(idx + 1)
        }
        return matches
    }

    private var totalFindMatches: Int {
        isMarkdownRendered ? markdownFindMatchBlockIds.count : codeFindMatchLines.count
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
        guard !isMarkdownRendered, !codeFindMatchLines.isEmpty else { return nil }
        return codeFindMatchLines[clampedFindIndex]
    }

    // MARK: - Body

    var body: some View {
        VStack(spacing: 0) {
            pathBreadcrumbHeader

            if isFindBarPresented && isTextOrCode {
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
                VStack(spacing: 1) {
                    Text(displayName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .accessibilityIdentifier("file-preview-title")
                    Text(metadataSubtitle)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                        .accessibilityIdentifier("file-preview-subtitle")
                }
                .frame(maxWidth: 230)
            }

            ToolbarItemGroup(placement: .topBarTrailing) {
                if preview?.kind == .markdown && !showRawSource && headings.count >= 2 {
                    Button {
                        Haptics.light()
                        showOutlineSheet = true
                    } label: {
                        Image(systemName: "list.bullet.indent")
                            .font(.subheadline.weight(.medium))
                    }
                    .accessibilityLabel(L10n.t("Document Outline", "文档目录"))
                    .accessibilityIdentifier("file-preview-toc-button")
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
        .onDisappear {
            cleanupAllShareTempDirs()
        }
        .task(id: "\(resolvedPath)|\(reloadToken)") {
            await loadPreview()
        }
        .onChange(of: findQuery) { _, _ in
            activeFindIndex = 0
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

    // MARK: - Top Breadcrumb & 2pt Reading Progress Bar

    private var pathBreadcrumbHeader: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    copyText(effectivePath)
                    copiedPath = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                        copiedPath = false
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: copiedPath ? "checkmark.circle.fill" : "folder")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(copiedPath ? NousTheme.ok : NousTheme.inkTertiary)
                        Text(Self.shortenedPath(effectivePath))
                            .font(.caption2.monospaced())
                            .foregroundStyle(copiedPath ? NousTheme.ok : NousTheme.inkSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if let range = ref.lineRangeLabel {
                            Text("#\(range)")
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                                .fixedSize()
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("Copy file path", "复制文件路径"))
                .accessibilityIdentifier("file-preview-breadcrumb-copy")

                Spacer(minLength: 4)

                if let nodeName = nodeDisplayName {
                    HStack(spacing: 4) {
                        Image(systemName: "desktopcomputer")
                            .font(.system(size: 9, weight: .semibold))
                        Text(nodeName)
                            .font(.caption2.weight(.medium))
                            .lineLimit(1)
                    }
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(NousTheme.surfaceElevated, in: Capsule())
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(NousTheme.surface)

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

            if isTextOrCode {
                Button {
                    Haptics.light()
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isFindBarPresented.toggle()
                    }
                    if isFindBarPresented {
                        isFindFieldFocused = true
                    } else {
                        findQuery = ""
                    }
                } label: {
                    Label(
                        isFindBarPresented
                            ? L10n.t("Hide Find Bar", "关闭文档内查找")
                            : L10n.t("Find in Document", "文档内查找"),
                        systemImage: "magnifyingglass"
                    )
                }
                .accessibilityIdentifier("file-preview-find-button")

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
                    Label(
                        L10n.t("Reader Font Size", "阅读字号"),
                        systemImage: "textformat.size"
                    )
                }
            }

            Divider()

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

            if canShareCurrentFile {
                Button {
                    Haptics.light()
                    prepareShare()
                } label: {
                    Label(L10n.t("Share Document", "分享文档"), systemImage: "square.and.arrow.up")
                }
                .accessibilityIdentifier("file-preview-share-button")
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
            if p.tooLarge && (p.content == nil || p.content?.isEmpty == true) && p.kind != .image && p.kind != .pdf {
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
                            onPushNested(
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
                .padding(.bottom, 48)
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
        let gutterWidth = CGFloat(gutterDigits) * 8.2 + 16
        let fontSize = round(12.5 * readerFontScale * 2) / 2
        let highlightRange: ClosedRange<Int>? = {
            guard let start = ref.startLine, start >= 1 else { return nil }
            let end = max(start, ref.endLine ?? start)
            return start...end
        }()

        return VStack(spacing: 0) {
            // Compact Code Viewer Control Bar
            HStack(spacing: 8) {
                Text(effectiveCodeLanguage.lowercased())
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(NousTheme.cardBackground, in: Capsule())
                    .overlay(Capsule().strokeBorder(NousTheme.hairline, lineWidth: 1))

                Text(L10n.t("\(lines.count) lines", "\(lines.count) 行"))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(NousTheme.inkTertiary)

                if let rangeLabel = ref.lineRangeLabel {
                    Text(rangeLabel)
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(NousTheme.accentSoft, in: Capsule())
                }

                Spacer()

                if preview.kind == .markdown {
                    Button {
                        Haptics.selection()
                        withAnimation(.easeInOut(duration: 0.16)) {
                            showRawSource = false
                        }
                    } label: {
                        Label(L10n.t("Rendered", "渲染"), systemImage: "doc.richtext")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("file-preview-back-to-rendered-button")
                }

                Button {
                    Haptics.selection()
                    wrapCodeLines.toggle()
                } label: {
                    Image(systemName: wrapCodeLines ? "text.alignleft" : "arrow.left.and.right")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(wrapCodeLines ? NousTheme.accent : NousTheme.inkSecondary)
                        .frame(width: 28, height: 26)
                        .background(
                            wrapCodeLines ? NousTheme.accentSoft : NousTheme.cardBackground,
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("Toggle line wrap", "切换自动换行"))
                .accessibilityIdentifier("file-preview-wrap-toggle")

                Button {
                    let copySource = isSvgPreview
                        ? (svgSourceText ?? preview.content ?? "")
                        : (preview.content ?? "")
                    copyText(copySource)
                    copiedContent = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                        copiedContent = false
                    }
                } label: {
                    Label(
                        copiedContent ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"),
                        systemImage: copiedContent ? "checkmark" : "doc.on.doc"
                    )
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(copiedContent ? NousTheme.ok : NousTheme.inkSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(NousTheme.codeHeaderBackground)
            .overlay(alignment: .bottom) {
                Divider().overlay(NousTheme.hairline)
            }

            if lines.isEmpty || (lines.count == 1 && lines[0].isEmpty) {
                emptyFilePlaceholder
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(NousTheme.codeBackground)
            } else {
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
                    .padding(.vertical, 8)

                    Group {
                        if wrapCodeLines {
                            ScrollView(.vertical) {
                                codeStack
                            }
                        } else {
                            GeometryReader { scrollGeo in
                                ScrollView([.vertical, .horizontal]) {
                                    codeStack
                                        .frame(minWidth: scrollGeo.size.width, alignment: .leading)
                                }
                            }
                        }
                    }
                    .background(NousTheme.codeBackground)
                    .modifier(ReadingScrollProgressModifier(progress: $readingProgress, isVisible: $showReadingProgress))
                    .onAppear {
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
            // Left accent rail for #Lstart-Lend highlighted range
            Rectangle()
                .fill(isTargetHighlighted ? NousTheme.accent : (isFindActive ? NousTheme.warn : Color.clear))
                .frame(width: 3)

            // Monospaced right-aligned line number gutter
            Text("\(lineNumber)")
                .font(.system(size: max(10.5, fontSize - 1), design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(isTargetHighlighted ? NousTheme.accent : NousTheme.inkTertiary)
                .frame(width: gutterWidth, alignment: .trailing)
                .padding(.trailing, 10)
                .padding(.vertical, 2.5)

            Rectangle()
                .fill(NousTheme.hairline)
                .frame(width: 1)

            Text(renderedLine)
                .textSelection(.enabled)
                .fixedSize(horizontal: !wrap, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 11)
                .padding(.vertical, 2.5)
        }
        .background(rowBg)
    }

    // MARK: - 3. Native Zoomable Image Reader (Direct LAN & E2EE Relay Safe, including `.svg`)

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
        VStack(spacing: 0) {
            if isSvgPreview {
                HStack(spacing: 8) {
                    Picker("", selection: $svgShowSource) {
                        Text(L10n.t("Preview", "预览")).tag(false)
                        Text(L10n.t("Source", "源码")).tag(true)
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 124)
                    .accessibilityIdentifier("file-svg-view-toggle")

                    Spacer(minLength: 4)

                    if !svgShowSource {
                        HStack(spacing: 3) {
                            ForEach(SvgBackdropMode.allCases, id: \.self) { mode in
                                Button {
                                    Haptics.selection()
                                    svgBackdrop = mode
                                } label: {
                                    Text(L10n.t(mode.englishLabel, mode.chineseLabel))
                                        .font(.caption2.weight(svgBackdrop == mode ? .semibold : .regular))
                                        .foregroundStyle(svgBackdrop == mode ? NousTheme.inkPrimary : NousTheme.inkSecondary)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 4)
                                        .background(
                                            svgBackdrop == mode ? NousTheme.cardBackground : Color.clear,
                                            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        )
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("file-svg-bg-\(mode.rawValue)")
                            }
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(NousTheme.codeHeaderBackground)
                .overlay(alignment: .bottom) {
                    Divider().overlay(NousTheme.hairline)
                }
            }

            if isSvgPreview && svgShowSource {
                codeReaderView(preview: preview)
            } else {
                ZStack {
                    (isSvgPreview ? svgCanvasBackground : NousTheme.surface).ignoresSafeArea()
                    #if canImport(UIKit)
                    if let uiImage = decodedImage {
                        ZoomablePreviewImageCanvas(image: uiImage)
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

            // Image metadata footer
            HStack(spacing: 10) {
                Text(preview.mimeType)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkSecondary)
                #if canImport(UIKit)
                if let px = imagePixelSize, px.width > 0, px.height > 0 {
                    Text("·")
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text("\(Int(px.width)) × \(Int(px.height))")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                #endif
                if preview.size > 0 {
                    Text("·")
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(Self.formattedBytes(preview.size))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                Spacer()
                if hasLoadedBinaryPayload || svgSourceText != nil {
                    Button {
                        Haptics.light()
                        prepareShare()
                    } label: {
                        Label(L10n.t("Share", "分享"), systemImage: "square.and.arrow.up")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(NousTheme.cardBackground)
            .overlay(alignment: .top) {
                Divider().overlay(NousTheme.hairline)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-image-reader")
        .task(id: "\(isSvgPreview)|\(svgBackdrop.rawValue)|\(svgRenderTheme.rawValue)") {
            guard isSvgPreview, let svgText = svgSourceText, !svgText.isEmpty else { return }
            await rerasterizeSvgPreview(svgText: svgText)
        }
    }

    // MARK: - 4. Native PDFKit Reader

    private func pdfReaderView(preview: FilePreviewResponse) -> some View {
        VStack(spacing: 0) {
            #if canImport(PDFKit) && canImport(UIKit)
            if let doc = pdfDocument {
                PDFKitDocumentRepresentable(document: doc)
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
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-preview-pdf-reader")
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
                            onBrowseFolder(folderItem)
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
        isLoading = true
        loadError = nil
        hasLoadedBinaryPayload = false
        binaryError = nil
        svgSourceText = nil
        svgShowSource = false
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
            // Keep rendered Markdown as default for reading comfort; for code files (.text) auto-scroll happens in codeReaderView.
            if fetched.kind == .image || fetched.kind == .pdf {
                await loadRawBinary(for: fetched, bypassCache: reloadToken > 0)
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
            // Do NOT retain rawBinaryData in @State; MultiHubStore.fileRawCache holds bounded bytes for on-demand share.
            if preview.kind == .pdf {
                #if canImport(PDFKit)
                let doc = PDFDocument(data: data)
                self.pdfDocument = doc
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
        return false
    }

    private func prepareShare() {
        let safeName = displayName
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
        let finalName = safeName.isEmpty ? "document.txt" : safeName
        let isMemoryOnly = (store?.activeHub?.storagePolicy == .memoryOnly)

        if let content = (isSvgPreview ? (svgSourceText ?? preview?.content) : preview?.content) {
            if isMemoryOnly {
                shareItem = ShareableFileItem(
                    subject: finalName,
                    tempFileURL: nil,
                    tempDirURL: nil,
                    fallbackText: content,
                    fallbackData: nil
                )
            } else {
                let data = Data(content.utf8)
                let created = writeTempShareFile(data: data, filename: finalName)
                if let dir = created?.dir {
                    createdShareTempDirs.append(dir)
                }
                shareItem = ShareableFileItem(
                    subject: finalName,
                    tempFileURL: created?.file,
                    tempDirURL: created?.dir,
                    fallbackText: content,
                    fallbackData: nil
                )
            }
            return
        }

        // Fetch binary share payload on-demand from MultiHubStore.fileRawCache (or network if evicted)
        guard hasLoadedBinaryPayload, let store, let p = preview else { return }
        Task { @MainActor in
            guard let data = try? await store.fetchFileRawData(target: target, path: p.path, bypassCache: false) else {
                return
            }
            if isMemoryOnly {
                shareItem = ShareableFileItem(
                    subject: finalName,
                    tempFileURL: nil,
                    tempDirURL: nil,
                    fallbackText: isSvgPreview ? svgSourceText : nil,
                    fallbackData: data
                )
            } else {
                let created = writeTempShareFile(data: data, filename: finalName)
                if let dir = created?.dir {
                    createdShareTempDirs.append(dir)
                }
                shareItem = ShareableFileItem(
                    subject: finalName,
                    tempFileURL: created?.file,
                    tempDirURL: created?.dir,
                    fallbackText: nil,
                    fallbackData: data
                )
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

    private static func shortenedPath(_ path: String) -> String {
        let parts = path.split(separator: "/", omittingEmptySubsequences: true)
        if parts.count <= 4 {
            return path
        }
        let tail = parts.suffix(3).joined(separator: "/")
        return "…/\(tail)"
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
            .scrollContentBackground(.hidden)
            .background(NousTheme.surface)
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

// MARK: - Zoomable Preview Image Canvas

#if canImport(UIKit)
private struct ZoomablePreviewImageCanvas: View {
    let image: UIImage

    @State private var committedScale: CGFloat = 1.0
    @State private var liveMagnification: CGFloat = 1.0
    @State private var committedOffset: CGSize = .zero
    @State private var liveDrag: CGSize = .zero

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
        GeometryReader { geo in
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .frame(width: geo.size.width, height: geo.size.height)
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
        }
    }
}
#endif

// MARK: - Native PDFKit Representable

#if canImport(PDFKit) && canImport(UIKit)
private struct PDFKitDocumentRepresentable: UIViewRepresentable {
    let document: PDFDocument

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.displaysPageBreaks = true
        view.backgroundColor = UIColor.systemGroupedBackground
        view.document = document
        return view
    }

    func updateUIView(_ uiView: PDFView, context: Context) {
        if uiView.document !== document {
            uiView.document = document
        }
    }
}
#endif

// MARK: - Activity Share Sheet for File URLs & Text

#if canImport(UIKit)
private struct FilePreviewActivityShareSheet: UIViewControllerRepresentable {
    let item: ShareableFileItem
    var onComplete: (() -> Void)? = nil

    func makeUIViewController(context: Context) -> UIActivityViewController {
        var activityItems: [Any] = []
        if let url = item.tempFileURL {
            activityItems.append(url)
        } else if let text = item.fallbackText {
            activityItems.append(text)
        } else if let data = item.fallbackData {
            activityItems.append(data)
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
