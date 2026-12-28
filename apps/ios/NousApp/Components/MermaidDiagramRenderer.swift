import Foundation
import NousCore
#if canImport(UIKit) && canImport(WebKit)
import UIKit
import WebKit

/// Shared, lazily-initialized offscreen `WKWebView` Mermaid renderer for iOS / iPadOS.
/// - 100% offline: loads bundled `mermaid.min.js` from `Bundle.main` via `WKUserScript`
///   and cancels every non-local navigation via `WKNavigationDelegate`.
/// - Serialized FIFO async render queue prevents concurrent DOM/config races.
/// - Bounded in-memory `NSCache` produces crisp Retina `UIImage` snapshots so `LazyVStack`
///   scrolling stays 60/120fps with zero live-WebView-per-cell overhead or scroll gesture conflicts.
@MainActor
final class MermaidDiagramRenderer: NSObject, WKNavigationDelegate {
    static let shared = MermaidDiagramRenderer()

    enum RenderError: LocalizedError, Sendable {
        case runtimeResourceMissing
        case hostNotReady
        case syntaxError(String)
        case snapshotFailed

        var errorDescription: String? {
            switch self {
            case .runtimeResourceMissing:
                return "Bundled mermaid.min.js resource was not found."
            case .hostNotReady:
                return "Mermaid offscreen host failed to initialize."
            case .syntaxError(let detail):
                return detail
            case .snapshotFailed:
                return "Failed to capture diagram snapshot."
            }
        }
    }

    private let imageCache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 64
        cache.totalCostLimit = 48 * 1024 * 1024
        return cache
    }()

    private var webView: WKWebView?
    private var isHostLoaded = false
    private var hostLoadContinuations: [CheckedContinuation<Void, Error>] = []
    private var renderSequence = 0
    private var isProcessingQueue = false
    private var queuedTasks: [() async -> Void] = []

    private override init() {
        super.init()
    }

    /// Synchronous cache lookup to render cached diagrams immediately with zero flicker.
    func cachedImage(
        source: String,
        theme: MermaidRenderTheme,
        widthBucket: Int
    ) -> UIImage? {
        let key = MermaidDiagramHelper.cacheKey(
            source: source,
            theme: theme,
            widthBucket: widthBucket
        ) as NSString
        return imageCache.object(forKey: key)
    }

    /// Renders a Mermaid diagram into a Retina `UIImage` via the shared serialized offscreen `WKWebView`.
    func render(
        source: String,
        theme: MermaidRenderTheme,
        targetWidth: CGFloat
    ) async throws -> UIImage {
        let normalized = MermaidDiagramHelper.normalizeSource(source)
        guard !normalized.isEmpty else {
            throw RenderError.syntaxError("Empty Mermaid diagram source")
        }

        let bucket = MermaidDiagramHelper.widthBucket(for: Double(targetWidth))
        let cacheKey = MermaidDiagramHelper.cacheKey(
            source: normalized,
            theme: theme,
            widthBucket: bucket
        ) as NSString

        if let cached = imageCache.object(forKey: cacheKey) {
            return cached
        }

        return try await enqueueSerialized { [self] in
            if let cached = self.imageCache.object(forKey: cacheKey) {
                return cached
            }
            let image = try await self.performRender(
                normalizedSource: normalized,
                theme: theme,
                targetWidth: CGFloat(bucket)
            )
            let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
            self.imageCache.setObject(image, forKey: cacheKey, cost: max(1, cost))
            return image
        }
    }

    private func enqueueSerialized<T: Sendable>(
        _ operation: @escaping @MainActor () async throws -> T
    ) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queuedTasks.append {
                do {
                    let result = try await operation()
                    continuation.resume(returning: result)
                } catch {
                    continuation.resume(throwing: error)
                }
            }
            drainQueueIfNeeded()
        }
    }

    private func drainQueueIfNeeded() {
        guard !isProcessingQueue else { return }
        isProcessingQueue = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            while !self.queuedTasks.isEmpty {
                let next = self.queuedTasks.removeFirst()
                await next()
            }
            self.isProcessingQueue = false
        }
    }

    private func ensureHostLoaded() async throws -> WKWebView {
        if let webView, isHostLoaded {
            return webView
        }

        if webView == nil {
            guard let scriptUrl = Bundle.main.url(forResource: "mermaid.min", withExtension: "js"),
                  let mermaidScriptSource = try? String(contentsOf: scriptUrl, encoding: .utf8),
                  !mermaidScriptSource.isEmpty else {
                throw RenderError.runtimeResourceMissing
            }

            let userContent = WKUserContentController()
            let mermaidUserScript = WKUserScript(
                source: mermaidScriptSource,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            userContent.addUserScript(mermaidUserScript)

            let config = WKWebViewConfiguration()
            config.userContentController = userContent
            config.websiteDataStore = .nonPersistent()
            config.defaultWebpagePreferences.allowsContentJavaScript = true

            let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 960, height: 720), configuration: config)
            view.navigationDelegate = self
            view.isOpaque = false
            view.backgroundColor = .clear
            view.scrollView.isScrollEnabled = false
            view.scrollView.contentInsetAdjustmentBehavior = .never
            self.webView = view

            let html = Self.buildInlineScriptlessHostHTML()
            view.loadHTMLString(html, baseURL: nil)
        }

        if isHostLoaded, let webView {
            return webView
        }

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            hostLoadContinuations.append(continuation)
        }

        guard let webView, isHostLoaded else {
            throw RenderError.hostNotReady
        }
        return webView
    }

    private func performRender(
        normalizedSource: String,
        theme: MermaidRenderTheme,
        targetWidth: CGFloat
    ) async throws -> UIImage {
        let webView = try await ensureHostLoaded()

        renderSequence += 1
        let renderId = "nous_ios_mmd_\(renderSequence)"
        let configJson = MermaidDiagramHelper.buildInitializeConfigJSON(theme: theme)
        let bgHex = MermaidDiagramHelper.surfaceBackgroundHex(for: theme)

        let jsBody = """
        return await window.__nousRenderMermaid(renderId, source, configJson, bgHex, minTargetWidth);
        """
        let arguments: [String: Any] = [
            "renderId": renderId,
            "source": normalizedSource,
            "configJson": configJson,
            "bgHex": bgHex,
            "minTargetWidth": Double(targetWidth),
        ]

        let rawResult = try await webView.callAsyncJavaScript(
            jsBody,
            arguments: arguments,
            in: nil,
            contentWorld: .page
        )

        guard let dict = rawResult as? [String: Any] else {
            throw RenderError.syntaxError("Unexpected renderer response")
        }

        let ok = (dict["ok"] as? Bool) ?? false
        guard ok else {
            let errMsg = (dict["error"] as? String) ?? "Mermaid syntax error"
            throw RenderError.syntaxError(errMsg)
        }

        let widthVal = (dict["width"] as? NSNumber)?.doubleValue ?? 360
        let heightVal = (dict["height"] as? NSNumber)?.doubleValue ?? 220
        let clampedW = max(120, min(1920, ceil(widthVal)))
        let clampedH = max(80, min(1920, ceil(heightVal)))

        webView.frame = CGRect(x: 0, y: 0, width: clampedW, height: clampedH)
        webView.setNeedsLayout()
        webView.layoutIfNeeded()

        // Allow WebKit compositor 1 frame to paint resized SVG cleanly before snapshotting
        try? await Task.sleep(for: .milliseconds(35))

        let snapConfig = WKSnapshotConfiguration()
        snapConfig.rect = CGRect(x: 0, y: 0, width: clampedW, height: clampedH)
        snapConfig.snapshotWidth = NSNumber(value: clampedW)
        snapConfig.afterScreenUpdates = true

        do {
            let image = try await webView.takeSnapshot(configuration: snapConfig)
            return image
        } catch {
            throw RenderError.snapshotFailed
        }
    }

    // MARK: - WKNavigationDelegate (Strict Zero-Network Blocking)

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

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isHostLoaded = true
        let waiters = hostLoadContinuations
        hostLoadContinuations.removeAll()
        for waiter in waiters {
            waiter.resume(returning: ())
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let waiters = hostLoadContinuations
        hostLoadContinuations.removeAll()
        for waiter in waiters {
            waiter.resume(throwing: error)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let waiters = hostLoadContinuations
        hostLoadContinuations.removeAll()
        for waiter in waiters {
            waiter.resume(throwing: error)
        }
    }

    /// Reuses `MermaidDiagramHelper.buildRenderHostHTML` with the `<script src>` tag omitted
    /// because `mermaid.min.js` is injected cleanly at `.atDocumentStart` via `WKUserScript`.
    private static func buildInlineScriptlessHostHTML() -> String {
        MermaidDiagramHelper.buildRenderHostHTML(mermaidScriptSrc: "mermaid.min.js")
            .replacingOccurrences(of: #"<script src="mermaid.min.js"></script>"#, with: "")
    }
}
#endif
