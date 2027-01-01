import NousCore
import Observation
import SwiftUI
#if canImport(UIKit) && canImport(WebKit)
import UIKit
import WebKit
#endif

// MARK: - Bounded Live WKWebView Pool (At Most 2 Simultaneous Inline Visual WebViews)

/// Caps simultaneous live `WKWebView` processes inside scrolling chat lists to prevent WebContent
/// memory spikes when a session contains >2 inline visual cards. Evicted cards freeze cleanly to a
/// cached snapshot (or lightweight tap-to-interact card) while preserving strict zero-network CSP.
@MainActor
@Observable
final class InlineVisualWebViewPool {
    static let defaultMaxCachedHeights = 128
    static let defaultMaxCachedDocuments = 64

    static let shared = InlineVisualWebViewPool(maxActiveWebViews: 2)

    let maxActiveWebViews: Int
    let maxCachedHeights: Int
    let maxCachedDocuments: Int
    /// Ordered from oldest (index 0) to most-recently-activated (last).
    private(set) var activeCardIds: [String] = []
    /// Per-card measured height remembered across freeze/reactivation cycles to prevent layout jump (LRU-bounded).
    @ObservationIgnored private var heightByCardId: [String: CGFloat] = [:]
    @ObservationIgnored private var heightAccessOrder: [String] = []
    /// Bounded LRU cache of sandboxed HTML documents keyed by content signature so activating one visual
    /// card never forces mounted siblings to re-run HTML/CSP regex transforms on SwiftUI re-renders.
    @ObservationIgnored private var sandboxedDocumentByKey: [String: (rawHtml: String, document: String)] = [:]
    @ObservationIgnored private var documentAccessOrder: [String] = []

    #if canImport(UIKit)
    @ObservationIgnored private let snapshotCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 24
        c.totalCostLimit = 16 * 1024 * 1024
        return c
    }()
    #endif

    init(
        maxActiveWebViews: Int = 2,
        maxCachedHeights: Int = InlineVisualWebViewPool.defaultMaxCachedHeights,
        maxCachedDocuments: Int = InlineVisualWebViewPool.defaultMaxCachedDocuments
    ) {
        self.maxActiveWebViews = max(1, maxActiveWebViews)
        self.maxCachedHeights = max(1, maxCachedHeights)
        self.maxCachedDocuments = max(1, maxCachedDocuments)
    }

    func isActive(_ cardId: String) -> Bool {
        activeCardIds.contains(cardId)
    }

    /// Auto-activates on appear if there is a free slot; if >= `maxActiveWebViews` are already live,
    /// leaves the newly mounted card in lightweight tap-to-interact mode until the user taps it
    /// (avoiding unbounded WKWebView churn during fast scrolling).
    func requestActivationOnAppear(_ cardId: String) {
        if activeCardIds.contains(cardId) {
            return
        }
        if activeCardIds.count < maxActiveWebViews {
            activeCardIds.append(cardId)
        }
    }

    /// Explicitly promotes a card to active (e.g. user tapped "Interact"), evicting the oldest active card if full.
    func promoteToActive(_ cardId: String) {
        if let idx = activeCardIds.firstIndex(of: cardId) {
            activeCardIds.remove(at: idx)
            activeCardIds.append(cardId)
            return
        }
        while activeCardIds.count >= maxActiveWebViews {
            activeCardIds.removeFirst()
        }
        activeCardIds.append(cardId)
    }

    /// Releases a live WKWebView slot immediately when a card scrolls offscreen or disappears.
    func release(_ cardId: String) {
        activeCardIds.removeAll(where: { $0 == cardId })
    }

    func recordHeight(_ height: CGFloat, for cardId: String) {
        heightByCardId[cardId] = height
        if let existingIdx = heightAccessOrder.firstIndex(of: cardId) {
            heightAccessOrder.remove(at: existingIdx)
        }
        heightAccessOrder.append(cardId)
        while heightAccessOrder.count > maxCachedHeights {
            let evicted = heightAccessOrder.removeFirst()
            heightByCardId.removeValue(forKey: evicted)
        }
    }

    func cachedHeight(for cardId: String) -> CGFloat? {
        guard let height = heightByCardId[cardId] else { return nil }
        if let existingIdx = heightAccessOrder.firstIndex(of: cardId) {
            heightAccessOrder.remove(at: existingIdx)
            heightAccessOrder.append(cardId)
        }
        return height
    }

    func sandboxedDocument(
        forSignature signature: String,
        rawHtml: String,
        theme: MermaidRenderTheme
    ) -> String {
        if let cached = sandboxedDocumentByKey[signature], cached.rawHtml == rawHtml {
            if let existingIdx = documentAccessOrder.firstIndex(of: signature) {
                documentAccessOrder.remove(at: existingIdx)
                documentAccessOrder.append(signature)
            }
            return cached.document
        }
        let built = SvgDiagramHelper.buildSandboxedInlineVisualHTML(rawHtml: rawHtml, theme: theme)
        sandboxedDocumentByKey[signature] = (rawHtml: rawHtml, document: built)
        if let existingIdx = documentAccessOrder.firstIndex(of: signature) {
            documentAccessOrder.remove(at: existingIdx)
        }
        documentAccessOrder.append(signature)
        while documentAccessOrder.count > maxCachedDocuments {
            let evicted = documentAccessOrder.removeFirst()
            sandboxedDocumentByKey.removeValue(forKey: evicted)
        }
        return built
    }

    #if canImport(UIKit)
    func snapshot(for key: String) -> UIImage? {
        snapshotCache.object(forKey: key as NSString)
    }

    func storeSnapshot(_ image: UIImage, for key: String) {
        let bytes = Int(image.size.width * image.scale * image.size.height * image.scale * 4)
        snapshotCache.setObject(image, forKey: key as NSString, cost: max(1024, bytes))
    }
    #endif
}

// MARK: - Sandboxed Zero-Network Inline Visual Card (`nous-visual` / `html-visual`)

struct InlineVisualCardView: View {
    let title: String
    let html: String
    var isStreaming: Bool = false

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.nousOnAsyncContentHeightChange) private var onAsyncContentHeightChange
    @State private var pool = InlineVisualWebViewPool.shared
    @State private var cardInstanceId = UUID().uuidString
    @State private var measuredHeight: CGFloat = 140
    @State private var isHeightCapped: Bool = false
    @State private var showSource = false
    @State private var copied = false
    @State private var isFullscreenPresented = false

    private static let maxInlineHeight: CGFloat = 560

    private var renderTheme: MermaidRenderTheme {
        colorScheme == .dark ? .dark : .light
    }

    private var contentSignature: String {
        "\(CodeHighlightCache.fnv1a64(html))-\(html.utf8.count)-\(renderTheme.rawValue)"
    }

    private var sandboxedDocument: String {
        pool.sandboxedDocument(forSignature: contentSignature, rawHtml: html, theme: renderTheme)
    }

    private var isWebViewActive: Bool {
        pool.isActive(cardInstanceId)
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
                if isWebViewActive {
                    ZStack(alignment: .bottom) {
                        SandboxedInlineVisualWebView(
                            htmlDocument: sandboxedDocument,
                            allowScroll: false,
                            onHeightChange: { nextHeight in
                                let rawHeight = ceil(nextHeight) + 4
                                let clamped = max(80, min(Self.maxInlineHeight, rawHeight))
                                let capped = rawHeight > Self.maxInlineHeight + 6
                                if isHeightCapped != capped {
                                    isHeightCapped = capped
                                }
                                if abs(clamped - measuredHeight) > 2 {
                                    measuredHeight = clamped
                                    pool.recordHeight(clamped, for: contentSignature)
                                    if let notify = onAsyncContentHeightChange {
                                        Task { @MainActor in
                                            await Task.yield()
                                            notify()
                                        }
                                    }
                                }
                            },
                            onSnapshotCaptured: { img in
                                pool.storeSnapshot(img, for: contentSignature)
                            }
                        )
                        .frame(height: measuredHeight)
                        .frame(maxWidth: .infinity)
                        .accessibilityIdentifier("inline-visual-webview")

                        if isHeightCapped {
                            VStack(spacing: 0) {
                                LinearGradient(
                                    colors: [
                                        NousTheme.cardBackground.opacity(0),
                                        NousTheme.cardBackground.opacity(0.92),
                                        NousTheme.cardBackground,
                                    ],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                                .frame(height: 52)
                                .allowsHitTesting(false)
                            }
                            .overlay(alignment: .bottom) {
                                Button {
                                    Haptics.light()
                                    isFullscreenPresented = true
                                } label: {
                                    Label(
                                        L10n.t("View full screen", "全屏查看全部"),
                                        systemImage: "arrow.up.left.and.arrow.down.right"
                                    )
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NousTheme.accent)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(.regularMaterial, in: Capsule())
                                    .overlay(
                                        Capsule().strokeBorder(NousTheme.accent.opacity(0.28), lineWidth: 0.75)
                                    )
                                    .shadow(color: Color.black.opacity(0.08), radius: 6, y: 2)
                                }
                                .buttonStyle(CalmPressButtonStyle())
                                .padding(.bottom, 10)
                                .accessibilityIdentifier("inline-visual-overflow-fullscreen-button")
                            }
                        }
                    }
                } else {
                    frozenOrDeferredVisualPlaceholder
                }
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
        .onAppear {
            if let savedHeight = pool.cachedHeight(for: contentSignature) {
                measuredHeight = savedHeight
            }
            if !isStreaming && !showSource {
                pool.requestActivationOnAppear(cardInstanceId)
            }
        }
        .onChange(of: isStreaming) { _, nowStreaming in
            if !nowStreaming && !showSource {
                pool.requestActivationOnAppear(cardInstanceId)
            }
        }
        .onChange(of: showSource) { _, showingSource in
            if showingSource {
                pool.release(cardInstanceId)
            } else if !isStreaming {
                pool.promoteToActive(cardInstanceId)
            }
        }
        .onDisappear {
            pool.release(cardInstanceId)
        }
        .sheet(isPresented: $isFullscreenPresented) {
            InlineVisualFullscreenSheet(title: title, html: html)
        }
    }

    #if canImport(UIKit) && canImport(WebKit)
    private var frozenOrDeferredVisualPlaceholder: some View {
        Button {
            Haptics.light()
            pool.promoteToActive(cardInstanceId)
        } label: {
            ZStack {
                if let frozen = pool.snapshot(for: contentSignature) {
                    Image(uiImage: frozen)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: measuredHeight)
                        .overlay(alignment: .bottomTrailing) {
                            Label(L10n.t("Tap to interact", "点击交互"), systemImage: "hand.tap.fill")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.primaryButtonFg)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(NousTheme.primaryButtonBg.opacity(0.9), in: Capsule())
                                .padding(10)
                        }
                } else {
                    VStack(spacing: 8) {
                        Image(systemName: "sparkles.rectangle.stack")
                            .font(.title3)
                            .foregroundStyle(NousTheme.accent)
                        Text(L10n.t("Interactive Visual Ready", "沙箱交互视图已就绪"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text(L10n.t("Tap to activate (memory-bounded sandbox)", "点击加载交互视图（内存受控沙箱）"))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: max(120, min(measuredHeight, 180)))
                    .background(NousTheme.surface)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("inline-visual-activate-button")
    }
    #endif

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
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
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
                        .frame(minWidth: 44, minHeight: 44)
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
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Copy HTML", "复制 HTML"))
            .accessibilityIdentifier("inline-visual-btn-copy")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 2)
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

    private var contentSignature: String {
        "\(CodeHighlightCache.fnv1a64(html))-\(html.utf8.count)-\(renderTheme.rawValue)"
    }

    private var sandboxedDocument: String {
        InlineVisualWebViewPool.shared.sandboxedDocument(
            forSignature: contentSignature,
            rawHtml: html,
            theme: renderTheme
        )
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
                        onHeightChange: { _ in },
                        onSnapshotCaptured: nil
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
    let onSnapshotCaptured: (@MainActor (UIImage) -> Void)?

    func makeCoordinator() -> Coordinator {
        Coordinator(onHeightChange: onHeightChange, onSnapshotCaptured: onSnapshotCaptured)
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
        context.coordinator.onSnapshotCaptured = onSnapshotCaptured
        webView.scrollView.isScrollEnabled = allowScroll
        webView.scrollView.bounces = allowScroll
        if context.coordinator.lastLoadedHTML != htmlDocument {
            context.coordinator.lastLoadedHTML = htmlDocument
            webView.loadHTMLString(htmlDocument, baseURL: nil)
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.snapshotTask?.cancel()
        coordinator.snapshotTask = nil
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
        var onSnapshotCaptured: (@MainActor (UIImage) -> Void)?
        var lastLoadedHTML: String = ""
        var snapshotTask: Task<Void, Never>? = nil

        init(
            onHeightChange: @escaping @MainActor (CGFloat) -> Void,
            onSnapshotCaptured: (@MainActor (UIImage) -> Void)?
        ) {
            self.onHeightChange = onHeightChange
            self.onSnapshotCaptured = onSnapshotCaptured
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard onSnapshotCaptured != nil else { return }
            snapshotTask?.cancel()
            snapshotTask = Task { @MainActor [weak self, weak webView] in
                try? await Task.sleep(for: .milliseconds(450))
                guard !Task.isCancelled, let self, let webView,
                      webView.bounds.width > 10, webView.bounds.height > 10 else { return }
                let config = WKSnapshotConfiguration()
                config.snapshotWidth = NSNumber(value: Double(min(webView.bounds.width, 640)))
                if let image = try? await webView.takeSnapshot(configuration: config) {
                    self.onSnapshotCaptured?(image)
                }
            }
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
