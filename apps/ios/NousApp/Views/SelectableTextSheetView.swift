import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct SelectableTextPayload: Identifiable, Equatable {
    let id = UUID()
    let title: String
    let rawMarkdown: String
    let allowQuote: Bool

    init(title: String, rawMarkdown: String, allowQuote: Bool = true) {
        self.title = title
        self.rawMarkdown = rawMarkdown
        self.allowQuote = allowQuote
    }
}

/// Reusable sheet backed by a read-only `UITextView` (`isSelectable = true`) so users can
/// natively drag iOS text selection handles across any lines, paragraphs, lists, or code snippets.
struct SelectableTextSheetView: View {
    enum DisplayMode: String, CaseIterable, Identifiable {
        case readable
        case markdown

        var id: String { rawValue }
    }

    let payload: SelectableTextPayload
    var onQuoteToComposer: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @State private var selectedDetent: PresentationDetent = .large
    @State private var displayMode: DisplayMode = .readable
    @State private var selectedExcerpt: String = ""
    @State private var didCopyAll = false

    private let sanitizedMarkdown: String
    private let readableText: String

    init(
        payload: SelectableTextPayload,
        onQuoteToComposer: ((String) -> Void)? = nil
    ) {
        self.payload = payload
        self.onQuoteToComposer = onQuoteToComposer
        let clean = TranscriptExporter.sanitizeSecrets(payload.rawMarkdown)
        self.sanitizedMarkdown = clean
        let formatted = MarkdownPlainTextFormatter.format(clean)
        self.readableText = formatted.isEmpty ? clean : formatted
    }

    private var displayedText: String {
        displayMode == .readable ? readableText : sanitizedMarkdown
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                VStack(spacing: 8) {
                    Picker(L10n.t("View Mode", "显示模式"), selection: $displayMode) {
                        Text(L10n.t("Readable", "正文"))
                            .tag(DisplayMode.readable)
                        Text(L10n.t("Markdown", "原始 Markdown"))
                            .tag(DisplayMode.markdown)
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("selectable-text-mode-picker")

                    HStack(spacing: 6) {
                        Image(systemName: selectedExcerpt.isEmpty ? "text.cursor" : "selection.pin.in.out")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(selectedExcerpt.isEmpty ? NousTheme.inkTertiary : NousTheme.accent)
                        Text(
                            selectedExcerpt.isEmpty
                                ? L10n.t(
                                    "Long-press and drag handles to select specific lines or words.",
                                    "长按并拖动光标即可自由选中局部行或片段。"
                                )
                                : L10n.t(
                                    "Selected \(selectedExcerpt.count) chars · Ready to copy or quote",
                                    "已选中 \(selectedExcerpt.count) 字 · 可直接复制或引用"
                                )
                        )
                        .font(.caption2)
                        .foregroundStyle(selectedExcerpt.isEmpty ? NousTheme.inkTertiary : NousTheme.accent)
                        .lineLimit(1)
                        Spacer(minLength: 0)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(NousTheme.surface)

                Divider().overlay(NousTheme.hairline)

                #if canImport(UIKit)
                SelectableUITextView(
                    text: displayedText,
                    isMonospaced: displayMode == .markdown,
                    colorScheme: colorScheme,
                    dynamicTypeSize: dynamicTypeSize,
                    selectedText: $selectedExcerpt
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(NousTheme.canvas)
                #else
                ScrollView {
                    Text(displayedText)
                        .font(displayMode == .markdown ? .callout.monospaced() : .body)
                        .foregroundStyle(NousTheme.inkPrimary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                }
                .background(NousTheme.canvas)
                #endif
            }
            .background(NousTheme.canvas.ignoresSafeArea())
            .navigationTitle(payload.title.isEmpty ? L10n.t("Select Text", "选择文字") : payload.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("selectable-text-done-button")
                }

                ToolbarItemGroup(placement: .bottomBar) {
                    Button {
                        Haptics.light()
                        #if canImport(UIKit)
                        UIPasteboard.general.string = displayedText
                        #endif
                        withAnimation(.easeInOut(duration: 0.16)) {
                            didCopyAll = true
                        }
                        Task { @MainActor in
                            try? await Task.sleep(for: .seconds(1.4))
                            withAnimation(.easeInOut(duration: 0.16)) {
                                didCopyAll = false
                            }
                        }
                    } label: {
                        Label(
                            didCopyAll ? L10n.t("Copied", "已复制") : L10n.t("Copy All", "复制全文"),
                            systemImage: didCopyAll ? "checkmark" : "doc.on.doc"
                        )
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(didCopyAll ? NousTheme.ok : NousTheme.inkPrimary)
                    }
                    .accessibilityIdentifier("selectable-text-copy-all-button")

                    Spacer()

                    if payload.allowQuote, let onQuoteToComposer {
                        Button {
                            Haptics.medium()
                            let rawSource = selectedExcerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                ? displayedText
                                : selectedExcerpt
                            let formattedQuote = Self.formatBlockquote(rawSource)
                            onQuoteToComposer(formattedQuote)
                            dismiss()
                        } label: {
                            Label(
                                selectedExcerpt.isEmpty
                                    ? L10n.t("Quote to Composer", "引用到输入框")
                                    : L10n.t("Quote Selection", "引用选中内容"),
                                systemImage: "quote.opening"
                            )
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                        }
                        .accessibilityIdentifier("selectable-text-quote-button")
                    }
                }
            }
            .onChange(of: displayMode) { _, _ in
                selectedExcerpt = ""
            }
        }
        .presentationDetents([.medium, .large], selection: $selectedDetent)
        .presentationDragIndicator(.visible)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("selectable-text-sheet")
    }

    private static func formatBlockquote(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        return trimmed
            .components(separatedBy: "\n")
            .map { $0.isEmpty ? ">" : "> \($0)" }
            .joined(separator: "\n")
    }
}

#if canImport(UIKit)
private struct SelectableUITextView: UIViewRepresentable {
    let text: String
    let isMonospaced: Bool
    let colorScheme: ColorScheme
    let dynamicTypeSize: DynamicTypeSize
    @Binding var selectedText: String

    func makeCoordinator() -> Coordinator {
        Coordinator(selectedText: $selectedText)
    }

    func makeUIView(context: Context) -> UITextView {
        let textView = UITextView()
        textView.isEditable = false
        textView.isSelectable = true
        textView.isScrollEnabled = true
        textView.alwaysBounceVertical = true
        textView.backgroundColor = .clear
        textView.dataDetectorTypes = []
        textView.adjustsFontForContentSizeCategory = true
        textView.textContainerInset = UIEdgeInsets(top: 16, left: 16, bottom: 28, right: 16)
        textView.textContainer.lineFragmentPadding = 0
        textView.tintColor = UIColor(NousTheme.accent)
        textView.delegate = context.coordinator
        textView.accessibilityIdentifier = "selectable-text-view"
        applyContent(to: textView, coordinator: context.coordinator, force: true)
        return textView
    }

    func updateUIView(_ uiView: UITextView, context: Context) {
        context.coordinator.selectedText = $selectedText
        uiView.tintColor = UIColor(NousTheme.accent)
        applyContent(to: uiView, coordinator: context.coordinator, force: false)
    }

    private func applyContent(to textView: UITextView, coordinator: Coordinator, force: Bool) {
        let needsUpdate = force
            || coordinator.lastText != text
            || coordinator.lastIsMonospaced != isMonospaced
            || coordinator.lastColorScheme != colorScheme
            || coordinator.lastDynamicTypeSize != dynamicTypeSize

        guard needsUpdate else { return }
        coordinator.lastText = text
        coordinator.lastIsMonospaced = isMonospaced
        coordinator.lastColorScheme = colorScheme
        coordinator.lastDynamicTypeSize = dynamicTypeSize

        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = isMonospaced ? 4.0 : 5.5
        paragraph.paragraphSpacing = isMonospaced ? 2.0 : 4.0

        let font: UIFont = isMonospaced
            ? UIFontMetrics(forTextStyle: .callout).scaledFont(
                for: UIFont.monospacedSystemFont(ofSize: 13.5, weight: .regular)
            )
            : UIFont.preferredFont(forTextStyle: .body)

        let inkColor = UIColor(NousTheme.inkPrimary)
        let attributed = NSAttributedString(
            string: text,
            attributes: [
                .font: font,
                .foregroundColor: inkColor,
                .paragraphStyle: paragraph,
            ]
        )

        textView.attributedText = attributed
        textView.selectedRange = NSRange(location: 0, length: 0)
        textView.setContentOffset(.zero, animated: false)
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var selectedText: Binding<String>
        var lastText: String?
        var lastIsMonospaced: Bool?
        var lastColorScheme: ColorScheme?
        var lastDynamicTypeSize: DynamicTypeSize?
        private var lastReportedSelection: String = ""

        init(selectedText: Binding<String>) {
            self.selectedText = selectedText
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            let range = textView.selectedRange
            let extracted: String
            if range.length > 0,
               let full = textView.text,
               let swiftRange = Range(range, in: full) {
                extracted = String(full[swiftRange])
            } else {
                extracted = ""
            }
            guard extracted != lastReportedSelection else { return }
            lastReportedSelection = extracted
            let binding = selectedText
            DispatchQueue.main.async {
                binding.wrappedValue = extracted
            }
        }
    }
}
#endif
