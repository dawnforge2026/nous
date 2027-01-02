import NousCore
import SwiftUI
#if canImport(UIKit) && canImport(WebKit)
import UIKit
import WebKit
#endif

// MARK: - Plugin Toast Banner Model

private struct PluginCanvasToast: Equatable, Identifiable {
    let id = UUID()
    let message: String
    let tone: Tone

    enum Tone: String, Equatable {
        case info
        case success
        case warn
        case error

        var icon: String {
            switch self {
            case .info: return "info.circle.fill"
            case .success: return "checkmark.circle.fill"
            case .warn: return "exclamationmark.triangle.fill"
            case .error: return "xmark.octagon.fill"
            }
        }

        var color: Color {
            switch self {
            case .info: return NousTheme.accent
            case .success: return NousTheme.ok
            case .warn: return NousTheme.warn
            case .error: return NousTheme.danger
            }
        }
    }
}

// MARK: - Bridge Dispatch Controller (Zero SwiftUI Re-render Churn)

@MainActor
final class PluginWebViewBridgeController {
    #if canImport(UIKit) && canImport(WebKit)
    weak var webView: WKWebView?
    #endif
    private var isPageLoaded: Bool = false
    private var queuedScripts: [String] = []
    private static let maxQueuedScripts = 64

    func markLoadingStarted() {
        isPageLoaded = false
        queuedScripts.removeAll()
    }

    func markDidFinishLoad() {
        isPageLoaded = true
        let pending = queuedScripts
        queuedScripts.removeAll()
        for script in pending {
            evaluateScriptNow(script)
        }
    }

    func dispatchHostMessage(_ message: JSONValue) {
        let script = PluginBridgeSecurity.buildHostDispatchScript(message: message)
        if isPageLoaded {
            evaluateScriptNow(script)
        } else {
            if queuedScripts.count >= Self.maxQueuedScripts {
                queuedScripts.removeFirst()
            }
            queuedScripts.append(script)
        }
    }

    func detach() {
        #if canImport(UIKit) && canImport(WebKit)
        webView = nil
        #endif
        isPageLoaded = false
        queuedScripts.removeAll()
    }

    private func evaluateScriptNow(_ script: String) {
        #if canImport(UIKit) && canImport(WebKit)
        guard let webView else { return }
        // Uses Swift async overload on @MainActor — never passes an unannotated ObjC closure
        // that could trigger Swift 6 `_swift_task_checkIsolatedSwift` SIGTRAP.
        Task { @MainActor [weak webView] in
            _ = try? await webView?.evaluateJavaScript(script)
        }
        #endif
    }
}

// MARK: - Zero-Network Sandboxed Plugin Canvas Host

/// Strictly isolated zero-network `WKWebView` host for Nous Plugin Surfaces.
/// - Non-persistent data store (`WKWebsiteDataStore.nonPersistent()`)
/// - Enforced zero-network CSP + stripped `<meta CSP>` & `<base>` tags
/// - `WKNavigationDelegate` cancels all non-initial/external navigations; `createWebViewWith` returns `nil`
/// - Per-load cryptographic `channelToken` verified on every `WKScriptMessage`
/// - Weak `WKScriptMessageHandler` proxy prevents retain cycles in `WKUserContentController`
/// - Live Light/Dark Craft 3.0 CSS token push & `/ws/ui` `plugin_snapshot_updated` push without reload
struct PluginCanvasView: View {
    @Bindable var store: MultiHubStore
    let pluginId: String
    let surfaceId: String
    var slot: PluginSurfaceSlot = .workstreamsTab
    var workstreamId: String? = nil
    var compactChrome: Bool = false
    var onOpenWorkstream: ((String) -> Void)? = nil
    var onOpenSession: ((String) -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL

    @State private var bridgeController = PluginWebViewBridgeController()
    @State private var bundle: PluginSurfaceBundleResponse? = nil
    @State private var bundleLoading = false
    @State private var bundleError: String? = nil
    @State private var channelToken: String = PluginBridgeSecurity.generateChannelToken()
    @State private var reloadTrigger = 0

    @State private var isRefreshingData = false
    @State private var isReloadingManifest = false
    @State private var isMutatingState = false
    @State private var showApprovalSheet = false
    @State private var showSandboxInfoPopover = false

    @State private var activeToast: PluginCanvasToast? = nil
    @State private var toastDismissTask: Task<Void, Never>? = nil

    private var plugin: PluginSummaryItem? {
        store.plugins.first(where: { $0.id == pluginId })
    }

    private var surface: PluginSurface? {
        plugin?.surfaces.first(where: { $0.id == surfaceId })
    }

    private var effectiveTheme: PluginThemeMode {
        colorScheme == .dark ? .dark : .light
    }

    private var currentSurfaceContext: PluginSurfaceContext {
        PluginSurfaceContext(
            pluginId: pluginId,
            surfaceId: surfaceId,
            slot: (surface?.slot ?? slot).rawValue,
            theme: effectiveTheme,
            density: .comfortable,
            isMobile: true,
            workstreamId: workstreamId,
            config: plugin?.config ?? [:],
            sources: (plugin?.dataSources ?? []).map {
                PluginSurfaceContextSource(id: $0.id, kind: $0.kind)
            }
        )
    }

    private var documentIdentity: String {
        "\(pluginId)::\(surfaceId)::\(bundle?.sha256 ?? "")::\(channelToken)"
    }

    private var navTitle: String {
        surface?.title ?? plugin?.name ?? pluginId
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            VStack(spacing: 0) {
                if compactChrome {
                    compactSubtabHeaderBar
                    Divider().overlay(NousTheme.hairline)
                }

                canvasContent
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .background(NousTheme.canvas.ignoresSafeArea())

            if let toast = activeToast {
                HStack(spacing: 8) {
                    Image(systemName: toast.tone.icon)
                        .font(.subheadline)
                        .foregroundStyle(toast.tone.color)
                    Text(toast.message)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(3)
                    Spacer(minLength: 4)
                    Button {
                        toastDismissTask?.cancel()
                        withAnimation(.easeOut(duration: 0.18)) {
                            activeToast = nil
                        }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(4)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(toast.tone.color.opacity(0.32), lineWidth: 1))
                .shadow(color: Color.black.opacity(0.10), radius: 10, y: 4)
                .padding(.horizontal, 16)
                .padding(.bottom, 12)
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .accessibilityIdentifier("plugin-canvas-toast")
            }
        }
        .animation(.easeInOut(duration: 0.2), value: activeToast?.id)
        .modifier(ConditionalPluginNavChromeModifier(
            enabled: !compactChrome,
            title: navTitle,
            hasDataSources: (plugin?.status == .enabled) && !(plugin?.dataSources.isEmpty ?? true),
            isRefreshingData: isRefreshingData,
            isReloadingManifest: isReloadingManifest,
            showSandboxInfoPopover: $showSandboxInfoPopover,
            onRefreshData: { Task { _ = await refreshPluginData(sourceId: nil, scopeKey: nil) } },
            onReloadManifest: { reloadPluginManifestAndBundle() }
        ))
        .sheet(isPresented: $showApprovalSheet) {
            PluginApprovalSheetView(
                store: store,
                pluginId: pluginId,
                initialPlugin: plugin
            ) { _ in
                reloadTrigger &+= 1
            }
        }
        .task(id: "\(pluginId)::\(surfaceId)::\(plugin?.status.rawValue ?? "none")::\(reloadTrigger)") {
            await loadSurfaceBundleIfEnabled()
        }
        .onChange(of: store.pluginsUpdatedEpoch) { _, _ in
            if let evt = store.lastPluginsUpdatedEvent {
                if evt.pluginId == nil || evt.pluginId == pluginId || evt.action == "reloaded" {
                    reloadTrigger &+= 1
                }
            } else {
                reloadTrigger &+= 1
            }
        }
        .onChange(of: colorScheme) { _, newScheme in
            let mode: PluginThemeMode = newScheme == .dark ? .dark : .light
            let msg = PluginBridgeSecurity.hostEventMessage(
                channelToken: channelToken,
                event: "theme",
                payload: PluginBridgeSecurity.themePayloadJSON(theme: mode, density: .comfortable)
            )
            bridgeController.dispatchHostMessage(msg)
        }
        .onChange(of: workstreamId) { _, _ in
            pushContextUpdateToWebView()
        }
        .onChange(of: plugin?.config) { _, _ in
            pushContextUpdateToWebView()
        }
        .onChange(of: store.pluginSnapshotEventRevision) { _, _ in
            guard let evt = store.lastPluginSnapshotEvent,
                  evt.pluginId == pluginId,
                  plugin?.status == .enabled else { return }
            Task {
                await pushLiveSnapshotUpdate(
                    pluginId: evt.pluginId,
                    sourceId: evt.sourceId,
                    scopeKey: evt.scopeKey
                )
            }
        }
        .onDisappear {
            toastDismissTask?.cancel()
            toastDismissTask = nil
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("plugin-canvas-view")
    }

    // MARK: - Compact Subtab Chrome (used inside `workstream.subtab`)

    private var compactSubtabHeaderBar: some View {
        HStack(spacing: 8) {
            Button {
                Haptics.light()
                showSandboxInfoPopover = true
            } label: {
                Image(systemName: "checkmark.shield.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.ok)
            }
            .buttonStyle(.plain)
            .popover(isPresented: $showSandboxInfoPopover) {
                sandboxShieldInfoPopover
            }
            .accessibilityIdentifier("plugin-sandbox-shield-button")

            Text(navTitle)
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)

            if let p = plugin, let version = p.version, !version.isEmpty {
                Text("v\(version)")
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
            }

            Spacer(minLength: 4)

            if plugin?.status == .enabled && !(plugin?.dataSources.isEmpty ?? true) {
                Button {
                    Task { _ = await refreshPluginData(sourceId: nil, scopeKey: nil) }
                } label: {
                    if isRefreshingData {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
                .buttonStyle(.plain)
                .disabled(isRefreshingData)
                .accessibilityLabel(L10n.t("Refresh plugin data", "刷新插件数据"))
                .accessibilityIdentifier("plugin-canvas-refresh-button")
            }

            Button {
                reloadPluginManifestAndBundle()
            } label: {
                if isReloadingManifest {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "arrow.triangle.2.circlepath")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                }
            }
            .buttonStyle(.plain)
            .disabled(isReloadingManifest)
            .accessibilityLabel(L10n.t("Reload plugin", "重载插件"))
            .accessibilityIdentifier("plugin-canvas-reload-button")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(NousTheme.surface)
    }

    private var sandboxShieldInfoPopover: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "checkmark.shield.fill")
                    .foregroundStyle(NousTheme.ok)
                Text(L10n.t("Zero-Network Sandbox", "零网络隔离沙箱"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
            }
            Text(L10n.t(
                "This plugin renders inside a non-persistent WKWebView with strict zero-network CSP. All external network requests, popups, and navigations are blocked; data flows solely through audited Hub APIs.",
                "该插件运行在无持久化存储的零网络 WKWebView 沙箱内：阻止所有外网请求、弹窗与页面跳转，数据仅通过受审计的 Hub 接口提供。"
            ))
            .font(.caption)
            .foregroundStyle(NousTheme.inkSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(14)
        .frame(maxWidth: 280)
        .presentationCompactAdaptation(.popover)
    }

    // MARK: - Main Canvas States

    @ViewBuilder
    private var canvasContent: some View {
        if let plugin {
            switch plugin.status {
            case .pendingApproval:
                stateCard(
                    icon: "exclamationmark.shield.fill",
                    tint: NousTheme.warn,
                    title: L10n.t("Approval Required", "插件待审批"),
                    subtitle: L10n.t(
                        "Review declared permissions and hash before enabling \"\(plugin.name)\".",
                        "启用「\(plugin.name)」前请先核对声明权限与权限哈希。"
                    ),
                    primaryLabel: L10n.t("Review Permissions", "查看并审批权限"),
                    primaryIdentifier: "plugin-canvas-review-approval-button"
                ) {
                    showApprovalSheet = true
                }

            case .disabled:
                stateCard(
                    icon: "power.circle",
                    tint: NousTheme.inkSecondary,
                    title: L10n.t("Plugin Disabled", "插件已禁用"),
                    subtitle: L10n.t(
                        "Enable \"\(plugin.name)\" to load this sandboxed canvas.",
                        "启用「\(plugin.name)」后即可加载此沙箱画布。"
                    ),
                    primaryLabel: L10n.t("Enable Plugin", "启用插件"),
                    primaryIdentifier: "plugin-canvas-enable-button"
                ) {
                    enableDisabledPlugin(plugin)
                }

            case .invalid:
                stateCard(
                    icon: "exclamationmark.octagon.fill",
                    tint: NousTheme.danger,
                    title: L10n.t("Invalid Plugin Manifest", "插件清单无效"),
                    subtitle: plugin.error ?? L10n.t("Failed to parse plugin manifest.", "解析插件清单失败。"),
                    primaryLabel: L10n.t("Reload Plugins", "重载插件"),
                    primaryIdentifier: "plugin-canvas-invalid-reload-button"
                ) {
                    reloadPluginManifestAndBundle()
                }

            case .enabled, .unknown:
                if bundleLoading && bundle == nil {
                    VStack(spacing: 12) {
                        ProgressView()
                        Text(L10n.t("Loading sandboxed canvas…", "正在加载零网络沙箱画布…"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .accessibilityIdentifier("plugin-canvas-loading")
                } else if let bundleError, bundle == nil {
                    stateCard(
                        icon: "exclamationmark.triangle.fill",
                        tint: NousTheme.warn,
                        title: L10n.t("Failed to Load Canvas", "加载插件画布失败"),
                        subtitle: bundleError,
                        primaryLabel: L10n.t("Retry", "重试"),
                        primaryIdentifier: "plugin-canvas-retry-button"
                    ) {
                        reloadTrigger &+= 1
                    }
                } else if let bundle {
                    #if canImport(UIKit) && canImport(WebKit)
                    let htmlDocument = PluginBridgeSecurity.buildPluginSurfaceDocument(
                        rawHtml: bundle.html,
                        theme: effectiveTheme,
                        density: .comfortable
                    )
                    let bootstrapScript = PluginBridgeSecurity.buildBootstrapUserScript(
                        channelToken: channelToken,
                        initialContext: currentSurfaceContext,
                        theme: effectiveTheme,
                        density: .comfortable
                    )
                    SandboxedPluginWKWebView(
                        htmlDocument: htmlDocument,
                        bootstrapUserScript: bootstrapScript,
                        documentIdentity: documentIdentity,
                        channelToken: channelToken,
                        bridgeController: bridgeController,
                        onRpcRequest: { request in
                            Task { @MainActor in
                                await handleValidatedRpcRequest(request, expectedToken: channelToken)
                            }
                        }
                    )
                    .accessibilityIdentifier("plugin-canvas-webview")
                    #else
                    ScrollView {
                        Text(bundle.html)
                            .font(.caption.monospaced())
                            .padding(16)
                    }
                    #endif
                } else {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text(L10n.t("Preparing canvas…", "正在准备画布…"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        } else {
            stateCard(
                icon: "puzzlepiece.extension",
                tint: NousTheme.inkTertiary,
                title: L10n.t("Plugin Not Found", "未找到插件"),
                subtitle: L10n.t(
                    "\"\(pluginId)\" is not currently loaded on this Hub.",
                    "当前 Hub 上未发现插件「\(pluginId)」。"
                ),
                primaryLabel: L10n.t("Reload Plugins", "重载插件"),
                primaryIdentifier: "plugin-canvas-missing-reload-button"
            ) {
                reloadPluginManifestAndBundle()
            }
        }
    }

    private func stateCard(
        icon: String,
        tint: Color,
        title: String,
        subtitle: String,
        primaryLabel: String,
        primaryIdentifier: String,
        action: @escaping () -> Void
    ) -> some View {
        VStack(spacing: 14) {
            Image(systemName: icon)
                .font(.largeTitle)
                .foregroundStyle(tint)

            VStack(spacing: 6) {
                Text(title)
                    .font(.headline.weight(.bold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Text(subtitle)
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 320)
            }

            Button {
                Haptics.light()
                action()
            } label: {
                HStack(spacing: 6) {
                    if isMutatingState || isReloadingManifest {
                        ProgressView()
                            .controlSize(.small)
                            .tint(NousTheme.primaryButtonFg)
                    }
                    Text(primaryLabel)
                        .font(.subheadline.weight(.semibold))
                }
                .foregroundStyle(NousTheme.primaryButtonFg)
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
                .background(NousTheme.primaryButtonBg, in: Capsule())
            }
            .buttonStyle(CalmPressButtonStyle())
            .disabled(isMutatingState || isReloadingManifest)
            .accessibilityIdentifier(primaryIdentifier)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Bundle & Live Sync Lifecycle

    private func loadSurfaceBundleIfEnabled() async {
        guard let activePlugin = plugin, activePlugin.status == .enabled else {
            bundle = nil
            bundleError = nil
            bundleLoading = false
            return
        }
        bundleLoading = true
        bundleError = nil
        do {
            let next = try await store.fetchPluginSurfaceBundle(
                pluginId: pluginId,
                surfaceId: surfaceId
            )
            if bundle?.sha256 != next.sha256 || bundle == nil {
                // Mint a fresh per-load cryptographic channelToken whenever document identity changes
                channelToken = PluginBridgeSecurity.generateChannelToken()
                bundle = next
            }
            bundleLoading = false
        } catch {
            bundleError = error.localizedDescription
            bundleLoading = false
        }
    }

    private func reloadPluginManifestAndBundle() {
        guard !isReloadingManifest else { return }
        Haptics.light()
        isReloadingManifest = true
        Task {
            do {
                _ = try await store.reloadPlugins()
                reloadTrigger &+= 1
                showToast(L10n.t("Reloaded plugin manifest & canvas", "已重新加载插件清单与视图"), tone: .success)
            } catch {
                showToast(error.localizedDescription, tone: .error)
            }
            isReloadingManifest = false
        }
    }

    private func enableDisabledPlugin(_ target: PluginSummaryItem) {
        guard !isMutatingState else { return }
        isMutatingState = true
        Task {
            do {
                _ = try await store.updatePluginState(id: target.id, enabled: true)
                reloadTrigger &+= 1
                Haptics.success()
            } catch {
                showToast(error.localizedDescription, tone: .error)
            }
            isMutatingState = false
        }
    }

    private func pushContextUpdateToWebView() {
        guard bundle != nil else { return }
        let msg = PluginBridgeSecurity.hostEventMessage(
            channelToken: channelToken,
            event: "context",
            payload: currentSurfaceContext.toJSONValue()
        )
        bridgeController.dispatchHostMessage(msg)
    }

    private func pushLiveSnapshotUpdate(pluginId: String, sourceId: String, scopeKey: String) async {
        do {
            let snap = try await store.fetchPluginSourceSnapshot(
                pluginId: pluginId,
                sourceId: sourceId,
                refresh: false,
                scopeKey: scopeKey.isEmpty ? nil : scopeKey
            )
            let eventPayload: JSONValue = .object([
                "pluginId": .string(pluginId),
                "sourceId": .string(sourceId),
                "scopeKey": .string(snap.scopeKey),
                "snapshot": snap.toJSONValue(),
            ])
            let msg = PluginBridgeSecurity.hostEventMessage(
                channelToken: channelToken,
                event: "data",
                payload: eventPayload
            )
            bridgeController.dispatchHostMessage(msg)
        } catch {
            // Ignore transient background fetch failures during live WS pushes
        }
    }

    @discardableResult
    private func refreshPluginData(sourceId: String?, scopeKey: String?) async -> [PluginSnapshotResponse] {
        guard let activePlugin = plugin, activePlugin.status == .enabled else { return [] }
        let targets: [PluginDataSourceSummary]
        if let sourceId, !sourceId.isEmpty {
            targets = activePlugin.dataSources.filter { $0.id == sourceId }
        } else {
            targets = activePlugin.dataSources
        }
        guard !targets.isEmpty else { return [] }

        isRefreshingData = true
        defer { isRefreshingData = false }

        var results: [PluginSnapshotResponse] = []
        for ds in targets {
            if let snap = try? await store.fetchPluginSourceSnapshot(
                pluginId: activePlugin.id,
                sourceId: ds.id,
                refresh: true,
                scopeKey: (scopeKey?.isEmpty == false) ? scopeKey : nil
            ) {
                results.append(snap)
                let eventPayload: JSONValue = .object([
                    "pluginId": .string(activePlugin.id),
                    "sourceId": .string(ds.id),
                    "scopeKey": .string(snap.scopeKey),
                    "snapshot": snap.toJSONValue(),
                ])
                let msg = PluginBridgeSecurity.hostEventMessage(
                    channelToken: channelToken,
                    event: "data",
                    payload: eventPayload
                )
                bridgeController.dispatchHostMessage(msg)
            }
        }
        return results
    }

    // MARK: - `window.nous` SDK RPC Handler

    private func handleValidatedRpcRequest(
        _ req: PluginValidatedRpcRequest,
        expectedToken: String
    ) async {
        do {
            let result = try await executeRpcMethod(req.method, params: req.params)
            let response = PluginBridgeSecurity.rpcSuccessMessage(
                channelToken: expectedToken,
                reqId: req.reqId,
                result: result
            )
            bridgeController.dispatchHostMessage(response)
        } catch let bridgeErr as PluginBridgeError {
            let response = PluginBridgeSecurity.rpcErrorMessage(
                channelToken: expectedToken,
                reqId: req.reqId,
                code: bridgeErr.code,
                message: bridgeErr.message
            )
            bridgeController.dispatchHostMessage(response)
        } catch {
            let response = PluginBridgeSecurity.rpcErrorMessage(
                channelToken: expectedToken,
                reqId: req.reqId,
                code: "RPC_ERROR",
                message: error.localizedDescription
            )
            bridgeController.dispatchHostMessage(response)
        }
    }

    private func executeRpcMethod(_ method: String, params: JSONValue) async throws -> JSONValue {
        guard let activePlugin = plugin, activePlugin.status == .enabled else {
            throw PluginBridgeError(code: "PLUGIN_NOT_ENABLED", message: "Plugin is not currently enabled")
        }

        switch method {
        case "getData":
            let sourceId = (params["sourceId"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !sourceId.isEmpty else {
                throw PluginBridgeError(code: "INVALID_PARAMS", message: "getData requires a non-empty sourceId")
            }
            let refresh = params["refresh"]?.boolValue ?? false
            let scopeKey = params["scopeKey"]?.stringValue
            let snap = try await store.fetchPluginSourceSnapshot(
                pluginId: activePlugin.id,
                sourceId: sourceId,
                refresh: refresh,
                scopeKey: (scopeKey?.isEmpty == false) ? scopeKey : nil
            )
            return snap.toJSONValue()

        case "refresh":
            let rawSourceId = params["sourceId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let sourceId = (rawSourceId?.isEmpty == false) ? rawSourceId : nil
            let rawScopeKey = params["scopeKey"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let scopeKey = (rawScopeKey?.isEmpty == false) ? rawScopeKey : nil
            let snapshots = await refreshPluginData(sourceId: sourceId, scopeKey: scopeKey)
            if sourceId != nil {
                return snapshots.first?.toJSONValue() ?? .null
            }
            return .array(snapshots.map { $0.toJSONValue() })

        case "storage.get":
            let key = (params["key"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty else {
                throw PluginBridgeError(code: "INVALID_PARAMS", message: "storage.get requires a non-empty key")
            }
            let res = try await store.getPluginKv(pluginId: activePlugin.id, key: key)
            return res.found ? (res.value ?? .null) : .null

        case "storage.set":
            let key = (params["key"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty else {
                throw PluginBridgeError(code: "INVALID_PARAMS", message: "storage.set requires a non-empty key")
            }
            let val = params["value"] ?? .null
            let res = try await store.setPluginKv(pluginId: activePlugin.id, key: key, value: val)
            return .object([
                "ok": .bool(true),
                "key": .string(res.key),
                "updatedAt": res.updatedAt.map { .number(Double($0)) } ?? .null,
            ])

        case "storage.delete":
            let key = (params["key"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty else {
                throw PluginBridgeError(code: "INVALID_PARAMS", message: "storage.delete requires a non-empty key")
            }
            let res = try await store.deletePluginKv(pluginId: activePlugin.id, key: key)
            return .object([
                "ok": .bool(res.ok),
                "deleted": .bool(res.deleted ?? true),
            ])

        case "action":
            let actionName = (params["name"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let payload = params["payload"] ?? .object([:])
            return try await executeHostAction(actionName, payload: payload, plugin: activePlugin)

        default:
            throw PluginBridgeError(code: "UNKNOWN_METHOD", message: "Unknown RPC method: \"\(method)\"")
        }
    }

    private func executeHostAction(
        _ actionName: String,
        payload: JSONValue,
        plugin activePlugin: PluginSummaryItem
    ) async throws -> JSONValue {
        guard !actionName.isEmpty else {
            throw PluginBridgeError(code: "INVALID_PARAMS", message: "Action name must be a non-empty string")
        }

        let allowedActions = activePlugin.permissions?.hostActions ?? []
        guard PluginBridgeSecurity.isHostActionAllowed(actionName, allowedHostActions: allowedActions) else {
            throw PluginBridgeError(
                code: "PERMISSION_DENIED",
                message: "Host action \"\(actionName)\" is not declared in plugin \"\(activePlugin.id)\" permissions.hostActions"
            )
        }

        func requireNonEmpty(_ field: String) throws -> String {
            let val = (payload[field]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !val.isEmpty else {
                throw PluginBridgeError(
                    code: "INVALID_PARAMS",
                    message: "Action \"\(actionName)\" requires a non-empty string field \"\(field)\""
                )
            }
            return val
        }

        switch actionName {
        // MARK: L0 Host Actions
        case "nav.openWorkstream":
            let wsId = try requireNonEmpty("workstreamId")
            if let onOpenWorkstream {
                onOpenWorkstream(wsId)
            } else {
                store.selectedPluginTarget = nil
                store.selectedSessionId = nil
                store.selectedTab = .fleet
                store.selectedWorkstreamId = wsId
            }
            return .object(["ok": .bool(true), "workstreamId": .string(wsId)])

        case "nav.openSession":
            let sid = try requireNonEmpty("sessionId")
            if let onOpenSession {
                onOpenSession(sid)
            } else {
                store.selectedPluginTarget = nil
                store.selectedWorkstreamId = nil
                store.selectedTab = .sessions
                store.selectedSessionId = sid
                Task { await store.openSession(sid) }
            }
            return .object(["ok": .bool(true), "sessionId": .string(sid)])

        case "nav.openExternalUrl":
            let rawUrl = try requireNonEmpty("url")
            let allowedDomains = activePlugin.permissions?.externalLinkDomains ?? []
            switch PluginBridgeSecurity.validateExternalUrl(rawUrl, allowedDomains: allowedDomains) {
            case .allowed(let url):
                openURL(url)
                return .object(["ok": .bool(true), "url": .string(url.absoluteString)])
            case .denied(let code, let message):
                throw PluginBridgeError(code: code, message: message)
            }

        case "ui.toast":
            let message = try requireNonEmpty("message")
            let rawTone = (payload["tone"]?.stringValue ?? "info").trimmingCharacters(in: .whitespacesAndNewlines)
            let tone = PluginCanvasToast.Tone(rawValue: rawTone) ?? .info
            showToast(message, tone: tone)
            return .object(["ok": .bool(true)])

        case "ui.copyText":
            let text = payload["text"]?.stringValue ?? ""
            guard !text.isEmpty else {
                throw PluginBridgeError(code: "INVALID_PARAMS", message: "Action \"ui.copyText\" requires non-empty \"text\"")
            }
            #if canImport(UIKit)
            UIPasteboard.general.string = text
            #endif
            Haptics.light()
            return .object(["ok": .bool(true), "copied": .bool(true)])

        case "data.refresh":
            let rawSourceId = payload["sourceId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let sourceId = (rawSourceId?.isEmpty == false) ? rawSourceId : nil
            let rawScopeKey = payload["scopeKey"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let scopeKey = (rawScopeKey?.isEmpty == false) ? rawScopeKey : nil
            let snaps = await refreshPluginData(sourceId: sourceId, scopeKey: scopeKey)
            return sourceId != nil ? (snaps.first?.toJSONValue() ?? .null) : .array(snaps.map { $0.toJSONValue() })

        // MARK: L1 Host Actions
        case "workstream.create":
            let title = try requireNonEmpty("title")
            let brief = payload["brief"]?.stringValue ?? payload["briefMd"]?.stringValue
            let rawPhase = payload["phase"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let validPhases: Set<String> = ["planning", "in_progress", "verifying", "ready_to_archive"]
            let phase = rawPhase.flatMap { validPhases.contains($0) ? $0 : nil }
            let coordinatorBotId = payload["coordinatorBotId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let projectId = payload["projectId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            return try await store.pluginCreateWorkstream(
                title: title,
                briefMd: brief,
                phase: phase,
                coordinatorBotId: (coordinatorBotId?.isEmpty == false) ? coordinatorBotId : nil,
                projectId: (projectId?.isEmpty == false) ? projectId : nil
            )

        case "session.createAndSend":
            let botId = try requireNonEmpty("botId")
            let prompt = try requireNonEmpty("prompt")
            let wsId = payload["workstreamId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = payload["title"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let ephemeralContext = payload["ephemeralContext"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let displayPreview = payload["displayPreview"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            return try await store.pluginCreateSessionAndSendTurn(
                botId: botId,
                prompt: prompt,
                workstreamId: (wsId?.isEmpty == false) ? wsId : nil,
                title: (title?.isEmpty == false) ? title : nil,
                ephemeralContext: (ephemeralContext?.isEmpty == false) ? ephemeralContext : nil,
                displayPreview: (displayPreview?.isEmpty == false) ? displayPreview : nil
            )

        case "stateBoard.upsert":
            let scope = try requireNonEmpty("scope")
            let validScopes: Set<String> = ["global", "project", "pack", "bot"]
            guard validScopes.contains(scope) else {
                throw PluginBridgeError(
                    code: "INVALID_PARAMS",
                    message: "Invalid stateBoard.upsert scope \"\(scope)\" (expected global|project|pack|bot)"
                )
            }
            let key = try requireNonEmpty("key")
            let summary = try requireNonEmpty("summary")
            let content = try requireNonEmpty("content")
            let scopeId = payload["scopeId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let rawTtl = payload["ttlDays"]?.intValue
            let ttlDays = rawTtl.flatMap { $0 > 0 ? $0 : nil }
            return try await store.pluginUpsertLiveStateBoard(
                scope: scope,
                scopeId: (scopeId?.isEmpty == false) ? scopeId : nil,
                key: key,
                summary: summary,
                content: content,
                ttlDays: ttlDays
            )

        default:
            throw PluginBridgeError(code: "UNSUPPORTED_ACTION", message: "Unsupported host action: \"\(actionName)\"")
        }
    }

    private func showToast(_ message: String, tone: PluginCanvasToast.Tone) {
        toastDismissTask?.cancel()
        withAnimation(.easeInOut(duration: 0.2)) {
            activeToast = PluginCanvasToast(message: message, tone: tone)
        }
        toastDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(2800))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.2)) {
                activeToast = nil
            }
        }
    }
}

// MARK: - Conditional Full-Screen Navigation Bar Chrome

private struct ConditionalPluginNavChromeModifier: ViewModifier {
    let enabled: Bool
    let title: String
    let hasDataSources: Bool
    let isRefreshingData: Bool
    let isReloadingManifest: Bool
    @Binding var showSandboxInfoPopover: Bool
    let onRefreshData: () -> Void
    let onReloadManifest: () -> Void

    func body(content: Content) -> some View {
        if enabled {
            content
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.hidden, for: .tabBar)
                .toolbar {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Button {
                            Haptics.light()
                            showSandboxInfoPopover = true
                        } label: {
                            Image(systemName: "checkmark.shield.fill")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.ok)
                        }
                        .popover(isPresented: $showSandboxInfoPopover) {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 6) {
                                    Image(systemName: "checkmark.shield.fill")
                                        .foregroundStyle(NousTheme.ok)
                                    Text(L10n.t("Zero-Network Sandbox", "零网络隔离沙箱"))
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(NousTheme.inkPrimary)
                                }
                                Text(L10n.t(
                                    "Isolated non-persistent WKWebView with strict zero-network CSP. External network requests and popups are blocked.",
                                    "无持久化存储的零网络 WKWebView 沙箱，已阻止所有外网请求与弹窗。"
                                ))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                            }
                            .padding(14)
                            .frame(maxWidth: 280)
                            .presentationCompactAdaptation(.popover)
                        }
                        .accessibilityLabel(L10n.t("Zero-network sandbox info", "零网络沙箱安全说明"))
                        .accessibilityIdentifier("plugin-sandbox-shield-button")

                        if hasDataSources {
                            Button {
                                Haptics.light()
                                onRefreshData()
                            } label: {
                                if isRefreshingData {
                                    ProgressView()
                                        .controlSize(.small)
                                } else {
                                    Image(systemName: "arrow.clockwise")
                                        .font(.subheadline.weight(.semibold))
                                }
                            }
                            .disabled(isRefreshingData)
                            .accessibilityLabel(L10n.t("Refresh plugin data", "刷新插件数据"))
                            .accessibilityIdentifier("plugin-canvas-refresh-button")
                        }

                        Button {
                            onReloadManifest()
                        } label: {
                            if isReloadingManifest {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Image(systemName: "arrow.triangle.2.circlepath")
                                    .font(.subheadline.weight(.semibold))
                            }
                        }
                        .disabled(isReloadingManifest)
                        .accessibilityLabel(L10n.t("Reload plugin", "重载插件"))
                        .accessibilityIdentifier("plugin-canvas-reload-button")
                    }
                }
        } else {
            content
        }
    }
}

// MARK: - Zero-Network `WKWebView` Representable

#if canImport(UIKit) && canImport(WebKit)
private struct SandboxedPluginWKWebView: UIViewRepresentable {
    let htmlDocument: String
    let bootstrapUserScript: String
    let documentIdentity: String
    let channelToken: String
    let bridgeController: PluginWebViewBridgeController
    let onRpcRequest: @MainActor (PluginValidatedRpcRequest) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(
            expectedChannelToken: channelToken,
            bridgeController: bridgeController,
            onRpcRequest: onRpcRequest
        )
    }

    func makeUIView(context: Context) -> WKWebView {
        let userContent = WKUserContentController()
        let proxy = WeakPluginScriptMessageProxy(target: context.coordinator)
        userContent.add(proxy, name: PluginBridgeSecurity.wkMessageHandlerName)

        let script = WKUserScript(
            source: bootstrapUserScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        userContent.addUserScript(script)

        let config = WKWebViewConfiguration()
        config.userContentController = userContent
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .automatic

        bridgeController.webView = webView
        bridgeController.markLoadingStarted()
        context.coordinator.lastDocumentIdentity = documentIdentity
        webView.loadHTMLString(htmlDocument, baseURL: nil)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.expectedChannelToken = channelToken
        context.coordinator.onRpcRequest = onRpcRequest
        bridgeController.webView = webView

        if context.coordinator.lastDocumentIdentity != documentIdentity {
            let userContent = webView.configuration.userContentController
            userContent.removeAllUserScripts()
            let script = WKUserScript(
                source: bootstrapUserScript,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            userContent.addUserScript(script)

            bridgeController.markLoadingStarted()
            context.coordinator.lastDocumentIdentity = documentIdentity
            webView.loadHTMLString(htmlDocument, baseURL: nil)
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.bridgeController.detach()
        let userContent = webView.configuration.userContentController
        userContent.removeScriptMessageHandler(forName: PluginBridgeSecurity.wkMessageHandlerName)
        userContent.removeAllUserScripts()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.stopLoading()
    }

    /// Weak proxy breaking the `WKUserContentController -> Handler` retain cycle cleanly.
    @MainActor
    private final class WeakPluginScriptMessageProxy: NSObject, WKScriptMessageHandler {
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
        var expectedChannelToken: String
        let bridgeController: PluginWebViewBridgeController
        var onRpcRequest: @MainActor (PluginValidatedRpcRequest) -> Void
        var lastDocumentIdentity: String = ""

        init(
            expectedChannelToken: String,
            bridgeController: PluginWebViewBridgeController,
            onRpcRequest: @escaping @MainActor (PluginValidatedRpcRequest) -> Void
        ) {
            self.expectedChannelToken = expectedChannelToken
            self.bridgeController = bridgeController
            self.onRpcRequest = onRpcRequest
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            bridgeController.markDidFinishLoad()
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            guard message.name == PluginBridgeSecurity.wkMessageHandlerName,
                  message.frameInfo.isMainFrame else {
                return
            }
            guard let validated = PluginBridgeSecurity.validateIncomingRpcBody(
                message.body,
                expectedToken: expectedChannelToken
            ) else {
                return
            }
            onRpcRequest(validated)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
        ) {
            // Allow ONLY the initial local `loadHTMLString(..., baseURL: nil)` main-frame navigation (`about:blank`).
            // Cancel every link click, form submission, subframe navigation, and external URL navigation.
            guard navigationAction.targetFrame?.isMainFrame == true,
                  navigationAction.navigationType == .other else {
                decisionHandler(.cancel)
                return
            }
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
