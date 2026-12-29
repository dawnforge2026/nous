import Foundation
import NousCore
#if canImport(UIKit) && canImport(WebKit)
import CoreGraphics
import UIKit
import WebKit

/// Shared, lazily-initialized offscreen `WKWebView` Mermaid renderer for iOS / iPadOS.
/// - 100% offline: loads bundled `mermaid.min.js` from `Bundle.main` via `WKUserScript`
///   and cancels every non-local navigation via `WKNavigationDelegate`.
/// - Attaches a hidden, non-interactive `WKWebView` container (`alpha = 0.01`,
///   `isUserInteractionEnabled = false`, `accessibilityElementsHidden = true`) to the active
///   foreground `UIWindowScene` key window during rendering so WebKit's compositor rasterizes
///   reliably on both real iOS devices and Simulator, detaching automatically when idle.
/// - Dual-path crisp Retina output:
///   1. Primary: Zero-network JS SVG-to-Canvas Retina PNG export (`htmlLabels: false`, zero `foreignObject` taint).
///   2. Fallback: Attached-window `WKWebView.takeSnapshot(configuration:)` after deterministic 2-RAF settle.
/// - Non-blank bitmap safeguard (`MermaidDiagramHelper.isRenderedBitmapNonBlank`) guarantees a
///   blank/transparent/solid-background image is NEVER cached as a valid diagram.
@MainActor
final class MermaidDiagramRenderer: NSObject, WKNavigationDelegate {
    static let shared = MermaidDiagramRenderer()

    enum RenderError: LocalizedError, Sendable {
        case runtimeResourceMissing
        case hostNotReady
        case syntaxError(String)
        case snapshotFailed
        case blankRender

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
            case .blankRender:
                return "Rendered Mermaid diagram image was blank."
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
    private var hostContainerView: UIView?
    private var idleDetachTask: Task<Void, Never>?
    private var isHostLoaded = false
    private var hostLoadContinuations: [UUID: CheckedContinuation<Void, Error>] = [:]
    private var renderSequence = 0
    private var isProcessingQueue = false
    private var queuedTasks: [() async -> Void] = []
    private var memoryWarningTask: Task<Void, Never>?

    private override init() {
        super.init()
        memoryWarningTask = Task { @MainActor [weak self] in
            for await _ in NotificationCenter.default.notifications(
                named: UIApplication.didReceiveMemoryWarningNotification
            ) {
                guard let self, !Task.isCancelled else { break }
                self.handleMemoryWarning()
            }
        }
    }

    deinit {
        idleDetachTask?.cancel()
        memoryWarningTask?.cancel()
        MainActor.assumeIsolated {
            hostContainerView?.removeFromSuperview()
            hostContainerView = nil
            webView = nil
        }
    }

    private func handleMemoryWarning() {
        imageCache.removeAllObjects()
        if !isProcessingQueue && queuedTasks.isEmpty {
            detachHostContainerNow()
        }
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

    /// Renders a Mermaid diagram into a verified non-blank Retina `UIImage`.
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

    /// Synchronous cache lookup for rasterized SVG images.
    func cachedSvgImage(
        source: String,
        backdrop: SvgBackdropMode,
        theme: MermaidRenderTheme,
        widthBucket: Int
    ) -> UIImage? {
        let key = SvgDiagramHelper.cacheKey(
            svg: source,
            backdrop: backdrop,
            theme: theme,
            widthBucket: widthBucket
        ) as NSString
        return imageCache.object(forKey: key)
    }

    /// Sanitizes and rasterizes an inline SVG or workspace `.svg` document into a crisp Retina `UIImage`
    /// using the shared window-attached offscreen `WKWebView`, serialized queue, and non-blank safeguard.
    func renderSvg(
        source: String,
        backdrop: SvgBackdropMode,
        theme: MermaidRenderTheme,
        targetWidth: CGFloat
    ) async throws -> UIImage {
        let sanitized = SvgDiagramHelper.sanitizeSvgMarkup(source)
        guard sanitized.ok, let cleanSvg = sanitized.svg else {
            throw RenderError.syntaxError(sanitized.error ?? "Invalid SVG markup")
        }

        let bucket = MermaidDiagramHelper.widthBucket(for: Double(targetWidth))
        let cacheKey = SvgDiagramHelper.cacheKey(
            svg: cleanSvg,
            backdrop: backdrop,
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
            let image = try await self.performSvgRender(
                sanitizedSvg: cleanSvg,
                backdrop: backdrop,
                theme: theme,
                targetWidth: CGFloat(bucket)
            )
            let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
            self.imageCache.setObject(image, forKey: cacheKey, cost: max(1, cost))
            return image
        }
    }

    private func performSvgRender(
        sanitizedSvg: String,
        backdrop: SvgBackdropMode,
        theme: MermaidRenderTheme,
        targetWidth: CGFloat
    ) async throws -> UIImage {
        let webView = try await ensureHostLoaded()
        let pixelScale = max(2.0, min(3.0, Double(webView.window?.screen.scale ?? UIScreen.main.scale)))
        let bgHex = SvgDiagramHelper.backdropBackgroundHex(backdrop: backdrop, theme: theme)
        let bgRgb = SvgDiagramHelper.backdropBackgroundRGB(backdrop: backdrop, theme: theme)
        let isCheckerboard = (backdrop == .checkerboard)
        let isDark = (theme == .dark)

        let jsBody = """
        return await window.__nousRenderSvg(svgMarkup, bgHex, isCheckerboard, isDark, minTargetWidth, pixelScale);
        """
        let arguments: [String: Any] = [
            "svgMarkup": sanitizedSvg,
            "bgHex": bgHex,
            "isCheckerboard": isCheckerboard,
            "isDark": isDark,
            "minTargetWidth": Double(targetWidth),
            "pixelScale": pixelScale,
        ]

        let rawResult = try await webView.callAsyncJavaScript(
            jsBody,
            arguments: arguments,
            in: nil,
            contentWorld: .page
        )

        guard let dict = rawResult as? [String: Any] else {
            throw RenderError.syntaxError("Unexpected SVG renderer response")
        }

        let ok = (dict["ok"] as? Bool) ?? false
        guard ok else {
            let errMsg = (dict["error"] as? String) ?? "SVG render error"
            throw RenderError.syntaxError(errMsg)
        }

        // Primary path: crisp Retina PNG from offscreen <canvas>
        if let pngBase64 = dict["pngBase64"] as? String,
           !pngBase64.isEmpty,
           let pngData = Data(base64Encoded: pngBase64) {
            let exportedScale = (dict["scale"] as? NSNumber)?.doubleValue ?? pixelScale
            if let image = UIImage(data: pngData, scale: CGFloat(max(1.0, exportedScale))),
               (isCheckerboard ? (image.cgImage != nil && image.size.width > 0) : Self.verifyNonBlankImage(image, background: bgRgb)) {
                return image
            }
        }

        // Fallback path: attached hidden UIWindow WKWebView.takeSnapshot with 2-RAF settle + 1 retry
        let widthVal = (dict["width"] as? NSNumber)?.doubleValue ?? 360
        let heightVal = (dict["height"] as? NSNumber)?.doubleValue ?? 220
        let clampedW = max(120, min(1920, ceil(widthVal)))
        let clampedH = max(80, min(1920, ceil(heightVal)))

        attachWebViewToActiveWindowIfNeeded(webView)
        let targetFrame = CGRect(x: 0, y: 0, width: clampedW, height: clampedH)
        hostContainerView?.frame = targetFrame
        webView.frame = targetFrame
        hostContainerView?.layoutIfNeeded()
        webView.setNeedsLayout()
        webView.layoutIfNeeded()

        let snapConfig = WKSnapshotConfiguration()
        snapConfig.rect = targetFrame
        snapConfig.snapshotWidth = NSNumber(value: clampedW)
        snapConfig.afterScreenUpdates = true

        for attempt in 0..<2 {
            _ = try? await webView.callAsyncJavaScript(
                "return await window.__nousWaitForPaint();",
                arguments: [:],
                in: nil,
                contentWorld: .page
            )
            if attempt > 0 {
                try? await Task.sleep(for: .milliseconds(120))
            }
            if let snapshot = try? await webView.takeSnapshot(configuration: snapConfig),
               (isCheckerboard ? (snapshot.cgImage != nil && snapshot.size.width > 0) : Self.verifyNonBlankImage(snapshot, background: bgRgb)) {
                return snapshot
            }
        }

        throw RenderError.blankRender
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
        idleDetachTask?.cancel()
        idleDetachTask = nil

        Task { @MainActor [weak self] in
            guard let self else { return }
            while !self.queuedTasks.isEmpty {
                let next = self.queuedTasks.removeFirst()
                await next()
            }
            self.isProcessingQueue = false
            self.scheduleIdleDetach()
        }
    }

    // MARK: - Active Window Attachment Lifecycle (Invisible, Non-Interactive, Auto-Detaching)

    private func activeKeyWindow() -> UIWindow? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let orderedScenes = scenes.sorted { lhs, rhs in
            scenePriority(lhs.activationState) > scenePriority(rhs.activationState)
        }
        for scene in orderedScenes {
            if let key = scene.windows.first(where: { $0.isKeyWindow && !$0.isHidden }) {
                return key
            }
            if let visible = scene.windows.first(where: { !$0.isHidden }) {
                return visible
            }
        }
        return orderedScenes.first?.windows.first
    }

    private func scenePriority(_ state: UIScene.ActivationState) -> Int {
        switch state {
        case .foregroundActive: return 3
        case .foregroundInactive: return 2
        case .background: return 1
        default: return 0
        }
    }

    private func attachWebViewToActiveWindowIfNeeded(_ view: WKWebView) {
        idleDetachTask?.cancel()
        idleDetachTask = nil

        guard let window = activeKeyWindow() else { return }

        let container: UIView
        if let existing = hostContainerView {
            container = existing
        } else {
            let host = UIView(frame: CGRect(x: 0, y: 0, width: 960, height: 720))
            host.backgroundColor = .clear
            host.alpha = 0.01
            host.isUserInteractionEnabled = false
            host.accessibilityElementsHidden = true
            host.clipsToBounds = true
            hostContainerView = host
            container = host
        }

        if view.superview !== container {
            view.removeFromSuperview()
            view.alpha = 1.0
            view.isUserInteractionEnabled = false
            view.accessibilityElementsHidden = true
            container.addSubview(view)
        }

        if container.superview !== window {
            container.removeFromSuperview()
            // Insert behind root content so it never disturbs layout, focus, or hit-testing
            // while remaining in the active UIWindow hierarchy for GPU/WebKit rasterization.
            window.insertSubview(container, at: 0)
        }
    }

    private func scheduleIdleDetach() {
        idleDetachTask?.cancel()
        idleDetachTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2.5))
            guard let self, !Task.isCancelled else { return }
            guard !self.isProcessingQueue && self.queuedTasks.isEmpty else { return }
            self.detachHostContainerNow()
        }
    }

    private func detachHostContainerNow() {
        idleDetachTask?.cancel()
        idleDetachTask = nil
        hostContainerView?.removeFromSuperview()
    }

    private func resetHostWebView(error: Error? = nil) {
        idleDetachTask?.cancel()
        idleDetachTask = nil
        isHostLoaded = false
        if let existing = webView {
            existing.navigationDelegate = nil
            existing.stopLoading()
            existing.removeFromSuperview()
            webView = nil
        }
        hostContainerView?.removeFromSuperview()
        hostContainerView = nil

        let waiters = hostLoadContinuations
        hostLoadContinuations.removeAll()
        let failure = error ?? RenderError.hostNotReady
        for (_, waiter) in waiters {
            waiter.resume(throwing: failure)
        }
    }

    private func timeoutHostLoad(waiterId: UUID) {
        guard hostLoadContinuations[waiterId] != nil else { return }
        resetHostWebView(error: RenderError.hostNotReady)
    }

    private func ensureHostLoaded() async throws -> WKWebView {
        if let webView, isHostLoaded {
            attachWebViewToActiveWindowIfNeeded(webView)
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
            view.isUserInteractionEnabled = false
            view.accessibilityElementsHidden = true
            view.scrollView.isScrollEnabled = false
            view.scrollView.contentInsetAdjustmentBehavior = .never
            self.webView = view

            attachWebViewToActiveWindowIfNeeded(view)

            let html = Self.buildInlineScriptlessHostHTML()
            view.loadHTMLString(html, baseURL: nil)
        } else if let webView {
            attachWebViewToActiveWindowIfNeeded(webView)
        }

        if isHostLoaded, let webView {
            return webView
        }

        let waiterId = UUID()
        let timeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(6))
            guard !Task.isCancelled else { return }
            self?.timeoutHostLoad(waiterId: waiterId)
        }
        defer { timeoutTask.cancel() }

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            if isHostLoaded {
                continuation.resume(returning: ())
                return
            }
            hostLoadContinuations[waiterId] = continuation
        }

        guard let webView, isHostLoaded else {
            throw RenderError.hostNotReady
        }
        attachWebViewToActiveWindowIfNeeded(webView)
        return webView
    }

    private func performRender(
        normalizedSource: String,
        theme: MermaidRenderTheme,
        targetWidth: CGFloat
    ) async throws -> UIImage {
        let webView = try await ensureHostLoaded()
        let pixelScale = max(2.0, min(3.0, Double(webView.window?.screen.scale ?? UIScreen.main.scale)))

        renderSequence += 1
        let renderId = "nous_ios_mmd_\(renderSequence)"
        let configJson = MermaidDiagramHelper.buildInitializeConfigJSON(theme: theme)
        let bgHex = MermaidDiagramHelper.surfaceBackgroundHex(for: theme)

        let jsBody = """
        return await window.__nousRenderMermaid(renderId, source, configJson, bgHex, minTargetWidth, pixelScale);
        """
        let arguments: [String: Any] = [
            "renderId": renderId,
            "source": normalizedSource,
            "configJson": configJson,
            "bgHex": bgHex,
            "minTargetWidth": Double(targetWidth),
            "pixelScale": pixelScale,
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

        // Primary path: crisp Retina PNG exported directly from SVG -> offscreen <canvas>
        if let pngBase64 = dict["pngBase64"] as? String,
           !pngBase64.isEmpty,
           let pngData = Data(base64Encoded: pngBase64) {
            let exportedScale = (dict["scale"] as? NSNumber)?.doubleValue ?? pixelScale
            if let image = UIImage(data: pngData, scale: CGFloat(max(1.0, exportedScale))),
               Self.verifyNonBlankImage(image, theme: theme) {
                return image
            }
        }

        // Fallback path: attached hidden UIWindow WKWebView.takeSnapshot with 2-RAF settle + 1 retry
        let widthVal = (dict["width"] as? NSNumber)?.doubleValue ?? 360
        let heightVal = (dict["height"] as? NSNumber)?.doubleValue ?? 220
        let clampedW = max(120, min(1920, ceil(widthVal)))
        let clampedH = max(80, min(1920, ceil(heightVal)))

        attachWebViewToActiveWindowIfNeeded(webView)
        let targetFrame = CGRect(x: 0, y: 0, width: clampedW, height: clampedH)
        hostContainerView?.frame = targetFrame
        webView.frame = targetFrame
        hostContainerView?.layoutIfNeeded()
        webView.setNeedsLayout()
        webView.layoutIfNeeded()

        let snapConfig = WKSnapshotConfiguration()
        snapConfig.rect = targetFrame
        snapConfig.snapshotWidth = NSNumber(value: clampedW)
        snapConfig.afterScreenUpdates = true

        for attempt in 0..<2 {
            _ = try? await webView.callAsyncJavaScript(
                "return await window.__nousWaitForPaint();",
                arguments: [:],
                in: nil,
                contentWorld: .page
            )
            if attempt > 0 {
                try? await Task.sleep(for: .milliseconds(120))
            }
            if let snapshot = try? await webView.takeSnapshot(configuration: snapConfig),
               Self.verifyNonBlankImage(snapshot, theme: theme) {
                return snapshot
            }
        }

        throw RenderError.blankRender
    }

    // MARK: - Non-Blank Image Safeguard

    private static func verifyNonBlankImage(_ image: UIImage, theme: MermaidRenderTheme) -> Bool {
        verifyNonBlankImage(image, background: MermaidDiagramHelper.surfaceBackgroundRGB(for: theme))
    }

    private static func verifyNonBlankImage(_ image: UIImage, background: MermaidRGB) -> Bool {
        guard let cgImage = image.cgImage, cgImage.width > 0, cgImage.height > 0 else {
            return false
        }
        let sampleW = 64
        let sampleH = 64
        let bytesPerRow = sampleW * 4
        var rgba = Data(count: sampleH * bytesPerRow)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue

        let drew: Bool = rgba.withUnsafeMutableBytes { rawBuf in
            guard let base = rawBuf.baseAddress,
                  let ctx = CGContext(
                    data: base,
                    width: sampleW,
                    height: sampleH,
                    bitsPerComponent: 8,
                    bytesPerRow: bytesPerRow,
                    space: colorSpace,
                    bitmapInfo: bitmapInfo
                  ) else {
                return false
            }
            ctx.interpolationQuality = .low
            ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: sampleW, height: sampleH))
            return true
        }
        guard drew else { return false }

        return MermaidDiagramHelper.isRenderedBitmapNonBlank(
            rgbaBytes: rgba,
            width: sampleW,
            height: sampleH,
            background: background
        )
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
        guard webView === self.webView else { return }
        isHostLoaded = true
        let waiters = hostLoadContinuations
        hostLoadContinuations.removeAll()
        for (_, waiter) in waiters {
            waiter.resume(returning: ())
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard webView === self.webView else { return }
        resetHostWebView(error: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === self.webView else { return }
        resetHostWebView(error: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === self.webView else { return }
        resetHostWebView(error: RenderError.hostNotReady)
    }

    /// Reuses `MermaidDiagramHelper.buildRenderHostHTML` with the `<script src>` tag omitted
    /// because `mermaid.min.js` is injected cleanly at `.atDocumentStart` via `WKUserScript`.
    private static func buildInlineScriptlessHostHTML() -> String {
        MermaidDiagramHelper.buildRenderHostHTML(mermaidScriptSrc: "mermaid.min.js")
            .replacingOccurrences(of: #"<script src="mermaid.min.js"></script>"#, with: "")
    }
}
#endif
