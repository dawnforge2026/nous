import NousCore
import SwiftUI
#if canImport(UIKit) && canImport(WebKit)
import UIKit
import WebKit
#endif

// MARK: - Sandboxed Zero-Network Inline Visual Card (`nous-visual` / `html-visual`)

struct InlineVisualCardView: View {
    let title: String
    let html: String
    var isStreaming: Bool = false

    @Environment(\.colorScheme) private var colorScheme
    @State private var measuredHeight: CGFloat = 140
    @State private var showSource = false
    @State private var copied = false
    @State private var isFullscreenPresented = false

    private var renderTheme: MermaidRenderTheme {
        colorScheme == .dark ? .dark : .light
    }

    private var sandboxedDocument: String {
        SvgDiagramHelper.buildSandboxedInlineVisualHTML(rawHtml: html, theme: renderTheme)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            headerBar

            if isStreaming {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(html.isEmpty ? "…" : html)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(12)
                }
                .background(NousTheme.codeBackground)
            } else if showSource {
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(CodeHighlightCache.highlighted(code: html, language: "html"))
                        .textSelection(.enabled)
                        .fixedSize(horizontal: true, vertical: true)
                        .padding(12)
                }
                .background(NousTheme.codeBackground)
                .accessibilityIdentifier("inline-visual-source-view")
            } else {
                #if canImport(UIKit) && canImport(WebKit)
                SandboxedInlineVisualWebView(
                    htmlDocument: sandboxedDocument,
                    allowScroll: false,
                    onHeightChange: { nextHeight in
                        let clamped = max(80, min(560, ceil(nextHeight) + 4))
                        if abs(clamped - measuredHeight) > 2 {
                            measuredHeight = clamped
                        }
                    }
                )
                .frame(height: measuredHeight)
                .frame(maxWidth: .infinity)
                .accessibilityIdentifier("inline-visual-webview")
                #else
                Text(html)
                    .font(.system(.caption, design: .monospaced))
                    .padding(12)
                #endif
            }
        }
        .background(NousTheme.cardBackground)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("inline-visual-card")
        .sheet(isPresented: $isFullscreenPresented) {
            InlineVisualFullscreenSheet(title: title, html: html)
        }
    }

    private var headerBar: some View {
        HStack(spacing: 6) {
            Image(systemName: "checkmark.shield.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.ok)

            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)

            Text(L10n.t("Sandboxed", "沙箱 · 零网络"))
                .font(.caption2.weight(.medium))
                .foregroundStyle(NousTheme.ok)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(NousTheme.ok.opacity(0.12), in: Capsule())

            Spacer(minLength: 4)

            if !isStreaming {
                Button {
                    Haptics.selection()
                    showSource.toggle()
                } label: {
                    Text(showSource ? L10n.t("Preview", "预览") : "HTML")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("inline-visual-source-toggle")

                Button {
                    Haptics.light()
                    isFullscreenPresented = true
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .frame(minWidth: 28, minHeight: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("Fullscreen visual", "全屏查看沙箱视图"))
                .accessibilityIdentifier("inline-visual-btn-fullscreen")
            }

            Button {
                Haptics.light()
                #if canImport(UIKit)
                UIPasteboard.general.string = html
                #endif
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(copied ? NousTheme.ok : NousTheme.inkSecondary)
                    .frame(minWidth: 28, minHeight: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Copy HTML", "复制 HTML"))
            .accessibilityIdentifier("inline-visual-btn-copy")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(NousTheme.codeHeaderBackground)
    }
}

private struct InlineVisualFullscreenSheet: View {
    let title: String
    let html: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var showSource = false
    @State private var copied = false

    private var renderTheme: MermaidRenderTheme {
        colorScheme == .dark ? .dark : .light
    }

    private var sandboxedDocument: String {
        SvgDiagramHelper.buildSandboxedInlineVisualHTML(rawHtml: html, theme: renderTheme)
    }

    var body: some View {
        NavigationStack {
            Group {
                if showSource {
                    ScrollView([.vertical, .horizontal], showsIndicators: true) {
                        Text(CodeHighlightCache.highlighted(code: html, language: "html"))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: true, vertical: true)
                            .padding(16)
                    }
                    .background(NousTheme.codeBackground)
                } else {
                    #if canImport(UIKit) && canImport(WebKit)
                    SandboxedInlineVisualWebView(
                        htmlDocument: sandboxedDocument,
                        allowScroll: true,
                        onHeightChange: { _ in }
                    )
                    #else
                    Text(html).padding(16)
                    #endif
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .topBarLeading) {
                    Button {
                        Haptics.light()
                        #if canImport(UIKit)
                        UIPasteboard.general.string = html
                        #endif
                        copied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    }
                }
                ToolbarItem(placement: .principal) {
                    Picker("", selection: $showSource) {
                        Text(L10n.t("Preview", "预览")).tag(false)
                        Text("HTML").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 140)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                        .accessibilityIdentifier("inline-visual-lightbox-done")
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("inline-visual-lightbox-sheet")
        }
    }
}

#if canImport(UIKit) && canImport(WebKit)
/// Strictly isolated zero-network `WKWebView` wrapper for `nous-visual` / `html-visual`.
/// - `websiteDataStore = .nonPersistent()` (zero persistent storage/cookies)
/// - `WKNavigationDelegate` cancels every non-`about:blank` navigation/request
/// - `WKScriptMessageHandler` receives bounded height updates via `nousVisualResize`
/// - Weak message handler proxy prevents retain cycles and cleans up deterministically on dismantle.
private struct SandboxedInlineVisualWebView: UIViewRepresentable {
    let htmlDocument: String
    let allowScroll: Bool
    let onHeightChange: @MainActor (CGFloat) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onHeightChange: onHeightChange)
    }

    func makeUIView(context: Context) -> WKWebView {
        let userContent = WKUserContentController()
        let proxy = WeakScriptMessageProxy(target: context.coordinator)
        userContent.add(proxy, name: "nousVisualResize")

        let config = WKWebViewConfiguration()
        config.userContentController = userContent
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = allowScroll
        webView.scrollView.bounces = allowScroll
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        context.coordinator.lastLoadedHTML = htmlDocument
        webView.loadHTMLString(htmlDocument, baseURL: nil)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onHeightChange = onHeightChange
        webView.scrollView.isScrollEnabled = allowScroll
        webView.scrollView.bounces = allowScroll
        if context.coordinator.lastLoadedHTML != htmlDocument {
            context.coordinator.lastLoadedHTML = htmlDocument
            webView.loadHTMLString(htmlDocument, baseURL: nil)
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "nousVisualResize")
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.stopLoading()
    }

    @MainActor
    private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
        weak var target: (any WKScriptMessageHandler)?

        init(target: any WKScriptMessageHandler) {
            self.target = target
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            target?.userContentController(userContentController, didReceive: message)
        }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var onHeightChange: @MainActor (CGFloat) -> Void
        var lastLoadedHTML: String = ""

        init(onHeightChange: @escaping @MainActor (CGFloat) -> Void) {
            self.onHeightChange = onHeightChange
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            guard message.name == "nousVisualResize",
                  let dict = message.body as? [String: Any],
                  let num = dict["height"] as? NSNumber else {
                return
            }
            let h = CGFloat(num.doubleValue)
            if h.isFinite && h > 0 {
                onHeightChange(h)
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }
            let scheme = url.scheme?.lowercased() ?? ""
            if scheme == "about" || url.absoluteString == "about:blank" {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor @Sendable () -> Void
        ) {
            completionHandler()
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
        ) {
            completionHandler(false)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor @Sendable (String?) -> Void
        ) {
            completionHandler(nil)
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            nil
        }
    }
}
#endif
