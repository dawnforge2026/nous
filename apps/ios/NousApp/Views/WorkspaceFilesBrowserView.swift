import NousCore
import SwiftUI

/// Calm Precision Workspace File Browser backed by `GET /api/v1/nodes/:nodeId/files/tree`.
/// Supports folder drill-down, instant filter search, a 1-tap `.md` Docs quick filter chip,
/// and opens any tapped file straight into `FilePreviewSheetView`.
struct WorkspaceFilesBrowserView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String?
    let nodeId: String
    let rootCwd: String
    var relPath: String = ""

    @State private var entries: [WorkspaceTreeEntry] = []
    @State private var isTruncated = false
    @State private var isLoading = true
    @State private var errorMessage: String? = nil
    @State private var searchQuery: String = ""
    @State private var onlyMarkdown = false
    @State private var selectedPreviewRef: ClickableFileRef? = nil

    private var navigationLabel: String {
        let trimmed = relPath.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        if trimmed.isEmpty {
            return (rootCwd as NSString).lastPathComponent.isEmpty
                ? L10n.t("Workspace Files", "工作区文件")
                : (rootCwd as NSString).lastPathComponent
        }
        return (trimmed as NSString).lastPathComponent
    }

    private var previewTarget: FilePreviewTarget {
        FilePreviewTarget(sessionId: sessionId, nodeId: nodeId, cwd: rootCwd)
    }

    private var filteredEntries: [WorkspaceTreeEntry] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let matching = entries.filter { entry in
            if onlyMarkdown && entry.kind == .file {
                let lower = entry.name.lowercased()
                if !(lower.hasSuffix(".md") || lower.hasSuffix(".markdown") || lower.hasSuffix(".mdx")) {
                    return false
                }
            }
            if !q.isEmpty {
                return entry.name.localizedCaseInsensitiveContains(q)
                    || entry.path.localizedCaseInsensitiveContains(q)
            }
            return true
        }
        return matching.sorted { lhs, rhs in
            if lhs.kind != rhs.kind {
                return lhs.kind == .dir
            }
            return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Filter Strip (Quick `.md` chip + path breadcrumb)
            HStack(spacing: 8) {
                Button {
                    Haptics.selection()
                    onlyMarkdown.toggle()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: onlyMarkdown ? "doc.richtext.fill" : "doc.richtext")
                            .font(.caption2.weight(.semibold))
                        Text(L10n.t(".md Docs Only", "仅看 .md 文档"))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(onlyMarkdown ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(
                        onlyMarkdown ? NousTheme.primaryButtonBg : NousTheme.cardBackground,
                        in: Capsule()
                    )
                    .overlay(
                        Capsule()
                            .strokeBorder(onlyMarkdown ? Color.clear : NousTheme.hairline, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("workspace-files-md-filter")

                Spacer()

                Text(relPath.isEmpty ? "/" : "/\(relPath)")
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
                    .lineLimit(1)
                    .truncationMode(.head)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 9)
            .background(NousTheme.surface)
            .overlay(alignment: .bottom) {
                Divider().overlay(NousTheme.hairline)
            }

            Group {
                if isLoading {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text(L10n.t("Loading workspace files…", "正在加载工作区文件…"))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(NousTheme.surface)
                } else if let errorMessage {
                    VStack(spacing: 12) {
                        Image(systemName: "folder.badge.questionmark")
                            .font(.largeTitle)
                            .foregroundStyle(NousTheme.warn)
                        Text(L10n.t("Unable to List Directory", "无法读取目录"))
                            .font(.headline)
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .multilineTextAlignment(.center)
                        Button {
                            Haptics.light()
                            Task { await loadEntries() }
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
                    .background(NousTheme.surface)
                } else if filteredEntries.isEmpty {
                    ContentUnavailableView(
                        onlyMarkdown
                            ? L10n.t("No Markdown Files Here", "当前目录无 Markdown 文件")
                            : L10n.t("No Matching Files", "没有匹配的文件"),
                        systemImage: onlyMarkdown ? "doc.richtext" : "folder",
                        description: Text(
                            onlyMarkdown
                                ? L10n.t("Open a subfolder or turn off the .md filter to view all files.", "可进入子目录或关闭 .md 筛选以查看全部文件。")
                                : L10n.t("Try clearing the search query.", "尝试清空搜索关键词。")
                        )
                    )
                    .background(NousTheme.surface)
                } else {
                    List {
                        Section {
                            ForEach(filteredEntries) { entry in
                                if entry.kind == .dir {
                                    NavigationLink {
                                        WorkspaceFilesBrowserView(
                                            store: store,
                                            sessionId: sessionId,
                                            nodeId: nodeId,
                                            rootCwd: rootCwd,
                                            relPath: entry.path
                                        )
                                    } label: {
                                        entryRow(entry)
                                    }
                                    .listRowBackground(NousTheme.cardBackground)
                                    .accessibilityIdentifier("workspace-dir-row-\(entry.name)")
                                } else {
                                    Button {
                                        Haptics.light()
                                        selectedPreviewRef = ClickableFileRef(
                                            path: entry.path,
                                            isAbsolute: false
                                        )
                                    } label: {
                                        entryRow(entry)
                                    }
                                    .buttonStyle(.plain)
                                    .listRowBackground(NousTheme.cardBackground)
                                    .accessibilityIdentifier("workspace-file-row-\(entry.name)")
                                }
                            }
                        } footer: {
                            if isTruncated {
                                Text(L10n.t(
                                    "Showing first \(entries.count) entries in this folder.",
                                    "仅显示当前目录前 \(entries.count) 项。"
                                ))
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkTertiary)
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                    .scrollContentBackground(.hidden)
                    .background(NousTheme.surface)
                }
            }
        }
        .navigationTitle(navigationLabel)
        .navigationBarTitleDisplayMode(.inline)
        .searchable(
            text: $searchQuery,
            placement: .navigationBarDrawer(displayMode: .always),
            prompt: L10n.t("Filter files or folders", "筛选文件或目录")
        )
        .refreshable {
            await loadEntries()
        }
        .task(id: "\(nodeId)|\(rootCwd)|\(relPath)") {
            await loadEntries()
        }
        .sheet(item: Binding(
            get: { selectedPreviewRef.map { IdentifiableFileRef(ref: $0) } },
            set: { if $0 == nil { selectedPreviewRef = nil } }
        )) { item in
            FilePreviewSheetView(
                store: store,
                initialRef: item.ref,
                target: previewTarget
            )
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workspace-files-browser-view")
    }

    private func entryRow(_ entry: WorkspaceTreeEntry) -> some View {
        HStack(spacing: 11) {
            Image(systemName: iconName(for: entry))
                .font(.subheadline.weight(.medium))
                .foregroundStyle(iconColor(for: entry))
                .frame(width: 24)

            VStack(alignment: .leading, spacing: 2) {
                Text(entry.name)
                    .font(.subheadline.weight(entry.kind == .dir ? .semibold : .regular))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if entry.kind == .file, let size = entry.size {
                    Text(formattedSize(size))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkTertiary)
                }
            }

            Spacer(minLength: 4)

            if entry.kind == .file {
                Image(systemName: "doc.text.magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkTertiary)
            }
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
    }

    private func loadEntries() async {
        isLoading = true
        errorMessage = nil
        do {
            let res = try await store.fetchWorkspaceFileTree(
                nodeId: nodeId,
                cwd: rootCwd,
                relPath: relPath,
                maxEntries: 200
            )
            self.entries = res.entries
            self.isTruncated = res.truncated
            self.isLoading = false
        } catch {
            self.errorMessage = error.localizedDescription
            self.isLoading = false
        }
    }

    private func iconName(for entry: WorkspaceTreeEntry) -> String {
        if entry.kind == .dir { return "folder.fill" }
        let lower = entry.name.lowercased()
        if lower.hasSuffix(".md") || lower.hasSuffix(".markdown") { return "doc.richtext.fill" }
        if lower.hasSuffix(".pdf") { return "doc.fill" }
        if lower.hasSuffix(".png") || lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") || lower.hasSuffix(".webp") || lower.hasSuffix(".svg") {
            return "photo.fill"
        }
        if lower.hasSuffix(".swift") || lower.hasSuffix(".ts") || lower.hasSuffix(".tsx") || lower.hasSuffix(".rs") || lower.hasSuffix(".py") || lower.hasSuffix(".go") {
            return "chevron.left.forwardslash.chevron.right"
        }
        if lower.hasSuffix(".json") || lower.hasSuffix(".yaml") || lower.hasSuffix(".yml") || lower.hasSuffix(".toml") {
            return "curlybraces"
        }
        return "doc.text"
    }

    private func iconColor(for entry: WorkspaceTreeEntry) -> Color {
        if entry.kind == .dir { return NousTheme.accent }
        let lower = entry.name.lowercased()
        if lower.hasSuffix(".md") || lower.hasSuffix(".markdown") { return NousTheme.ok }
        if lower.hasSuffix(".pdf") { return NousTheme.danger }
        if lower.hasSuffix(".png") || lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") || lower.hasSuffix(".webp") {
            return NousTheme.delegation
        }
        return NousTheme.inkSecondary
    }

    private func formattedSize(_ bytes: Int) -> String {
        if bytes >= 1_048_576 {
            return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
        }
        if bytes >= 1024 {
            return String(format: "%.1f KB", Double(bytes) / 1024.0)
        }
        return "\(bytes) B"
    }
}

private struct IdentifiableFileRef: Identifiable {
    let id = UUID()
    let ref: ClickableFileRef
}
