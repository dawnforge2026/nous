import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Clean native SwiftUI Markdown renderer with:
/// - Formatted headings, lists, bold, links via `AttributedString(markdown:)`
/// - Horizontal-scroll fenced code blocks with one-tap Copy button
/// - Inline image thumbnails with tap-to-open pinch-to-zoom Lightbox
struct MarkdownContentView: View {
    let text: String
    let artifacts: [ArtifactRef]

    @State private var copiedBlockIndex: Int? = nil
    @State private var lightboxUrl: URL? = nil

    private enum Block: Identifiable {
        case markdown(Int, String)
        case code(Int, language: String, content: String)

        var id: Int {
            switch self {
            case .markdown(let i, _): return i
            case .code(let i, _, _): return i
            }
        }
    }

    private var blocks: [Block] {
        var result: [Block] = []
        let lines = text.components(separatedBy: "\n")
        var currentMarkdown: [String] = []
        var currentCode: [String] = []
        var codeLang = ""
        var inCode = false
        var blockIdx = 0

        func flushMarkdown() {
            let joined = currentMarkdown.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty {
                result.append(.markdown(blockIdx, joined))
                blockIdx += 1
            }
            currentMarkdown.removeAll()
        }

        for line in lines {
            if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                if inCode {
                    result.append(.code(blockIdx, language: codeLang, content: currentCode.joined(separator: "\n")))
                    blockIdx += 1
                    currentCode.removeAll()
                    codeLang = ""
                    inCode = false
                } else {
                    flushMarkdown()
                    codeLang = String(line.trimmingCharacters(in: .whitespaces).dropFirst(3)).trimmingCharacters(in: .whitespaces)
                    inCode = true
                }
            } else if inCode {
                currentCode.append(line)
            } else {
                currentMarkdown.append(line)
            }
        }

        if inCode && !currentCode.isEmpty {
            result.append(.code(blockIdx, language: codeLang, content: currentCode.joined(separator: "\n")))
        } else {
            flushMarkdown()
        }
        return result
    }

    private var imageArtifacts: [ArtifactRef] {
        artifacts.filter { $0.mime.lowercased().hasPrefix("image/") && $0.downloadUrl != nil }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(blocks) { block in
                switch block {
                case .markdown(_, let md):
                    if let attributed = try? AttributedString(
                        markdown: md,
                        options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                    ) {
                        Text(attributed)
                            .font(.body)
                            .textSelection(.enabled)
                    } else {
                        Text(md)
                            .font(.body)
                            .textSelection(.enabled)
                    }

                case .code(let idx, let lang, let code):
                    VStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Text(lang.isEmpty ? "code" : lang)
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button {
                                #if canImport(UIKit)
                                UIPasteboard.general.string = code
                                #endif
                                copiedBlockIndex = idx
                                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                                    if copiedBlockIndex == idx { copiedBlockIndex = nil }
                                }
                            } label: {
                                Label(copiedBlockIndex == idx ? "Copied" : "Copy", systemImage: copiedBlockIndex == idx ? "checkmark" : "doc.on.doc")
                                    .font(.caption2)
                            }
                            .buttonStyle(.borderless)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.secondary.opacity(0.14))

                        ScrollView(.horizontal, showsIndicators: true) {
                            Text(code)
                                .font(.caption.monospaced())
                                .textSelection(.enabled)
                                .padding(10)
                        }
                    }
                    .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                }
            }

            if !imageArtifacts.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(imageArtifacts) { artifact in
                            if let urlStr = artifact.downloadUrl, let url = URL(string: urlStr) {
                                AsyncImage(url: url) { phase in
                                    switch phase {
                                    case .success(let image):
                                        image
                                            .resizable()
                                            .scaledToFill()
                                            .frame(width: 112, height: 112)
                                            .clipShape(RoundedRectangle(cornerRadius: 10))
                                            .onTapGesture { lightboxUrl = url }
                                    case .failure:
                                        RoundedRectangle(cornerRadius: 10)
                                            .fill(Color.secondary.opacity(0.15))
                                            .frame(width: 112, height: 112)
                                            .overlay(Image(systemName: "photo").foregroundStyle(.secondary))
                                    default:
                                        ProgressView()
                                            .frame(width: 112, height: 112)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { lightboxUrl != nil },
            set: { if !$0 { lightboxUrl = nil } }
        )) {
            if let url = lightboxUrl {
                ImageLightboxSheet(url: url)
            }
        }
    }
}

private struct ImageLightboxSheet: View {
    let url: URL
    @Environment(\.dismiss) private var dismiss
    @State private var scale: CGFloat = 1.0

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                AsyncImage(url: url) { phase in
                    if case .success(let image) = phase {
                        image
                            .resizable()
                            .scaledToFit()
                            .scaleEffect(scale)
                            .gesture(
                                MagnifyGesture()
                                    .onChanged { value in
                                        scale = max(1.0, min(5.0, value.magnification))
                                    }
                            )
                    } else {
                        ProgressView().tint(.white)
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .foregroundStyle(.white)
                }
            }
        }
    }
}
