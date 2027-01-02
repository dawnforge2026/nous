import Foundation
import XCTest
@testable import NousCore

private final class MockPluginTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:8788"

    struct RecordedRequest: Sendable {
        let method: String
        let path: String
        let headers: [String: String]
        let bodyText: String?
    }

    private let lock = NSLock()
    private var _requests: [RecordedRequest] = []
    private var _onFrame: (@Sendable (UiWsFrame) -> Void)?
    private let handler: @Sendable (String, String, [String: String], Data?) throws -> HubHttpResponse

    var requests: [RecordedRequest] {
        lock.withLock { _requests }
    }

    init(handler: @escaping @Sendable (String, String, [String: String], Data?) throws -> HubHttpResponse) {
        self.handler = handler
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        lock.withLock {
            let bodyText = body.flatMap { String(data: $0, encoding: .utf8) }
            _requests.append(RecordedRequest(method: method, path: path, headers: headers, bodyText: bodyText))
        }
        return try handler(method, path, headers, body)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        lock.withLock { _onFrame = onFrame }
        return UiEventStreamHandle(updateSubscription: { _, _ in }, close: {})
    }

    func emitWsFrame(_ frame: UiWsFrame) {
        let callback = lock.withLock { _onFrame }
        callback?(frame)
    }

    func uploadArtifact(data: Data, mimeType: String, sessionId: String?, filename: String?) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("Not implemented in mock")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 3 }
    func close() async {}
}

@MainActor
private final class RecordingPluginSyncDelegate: SyncEngineDelegate {
    var pluginsUpdatedEvents: [PluginsUpdatedEvent] = []
    var snapshotUpdatedEvents: [PluginSnapshotUpdatedEvent] = []

    func syncEngineDidUpdateSnapshot(_ snapshot: CachedHubSnapshot) {}
    func syncEngineDidUpdateConnection(_ status: ConnectionStatus) {}
    func syncEngineDidReceiveEphemeralDelta(_ delta: LiveStreamDelta) {}
    func syncEngineDidReceiveDurableEvent(_ event: SessionEvent) {}
    func syncEngineDidFollowRollover(from oldSessionId: String, to newSessionId: String) {}
    func syncEngineDidSelfDestruct(hubId: String, reason: String) {}

    func syncEngineDidReceivePluginsUpdated(_ event: PluginsUpdatedEvent) {
        pluginsUpdatedEvents.append(event)
    }

    func syncEngineDidReceivePluginSnapshotUpdated(_ event: PluginSnapshotUpdatedEvent) {
        snapshotUpdatedEvents.append(event)
    }
}

final class PluginCanvasHostTests: XCTestCase {

    // MARK: - 1. HTML Sanitization (`<meta CSP>` & `<base>` Stripping)

    func testSanitizeBundleHtmlStripsMetaCspAndBaseTags() {
        let hostile = """
        <!doctype html>
        <html>
        <head>
          <META http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
          <meta name="x" http-equiv=' content-security-policy ' content="connect-src https://evil.example">
          <meta http-equiv=content-security-policy content="default-src *">
          <BASE href="https://evil.example/hijack/" target="_top">
          <meta name="viewport" content="width=device-width">
          <style>.card { color: var(--text-primary); }</style>
        </head>
        <body>
          <div id="root">Safe Plugin UI</div>
          <script>window.nous.getContext();</script>
        </body>
        </html>
        """

        let sanitized = PluginBridgeSecurity.sanitizeBundleHtml(hostile)
        XCTAssertFalse(sanitized.localizedCaseInsensitiveContains("content-security-policy"))
        XCTAssertFalse(sanitized.localizedCaseInsensitiveContains("<base"))
        XCTAssertTrue(sanitized.contains(#"<meta name="viewport" content="width=device-width">"#))
        XCTAssertTrue(sanitized.contains("Safe Plugin UI"))
        XCTAssertTrue(sanitized.contains("window.nous.getContext();"))

        // Wrapped document re-injects ONLY strict zero-network CSP and Craft 3.0 tokens
        let wrapped = PluginBridgeSecurity.buildPluginSurfaceDocument(
            rawHtml: hostile,
            theme: .dark
        )
        XCTAssertTrue(wrapped.contains(#"<meta http-equiv="Content-Security-Policy" content="\#(PluginBridgeSecurity.zeroNetworkCSP)" />"#))
        XCTAssertFalse(wrapped.contains("evil.example"))
        XCTAssertTrue(wrapped.contains("--bg-canvas: #090a0d;"))
        XCTAssertTrue(wrapped.contains("data-theme=\"dark\""))
        XCTAssertTrue(wrapped.contains("Safe Plugin UI"))
    }

    // MARK: - 2. External Link Domain Allowlist Matching & URL Validation

    func testExternalLinkDomainMatchingAndProtocolValidation() {
        // Exact domain matches (case-insensitive, trailing dot normalized)
        XCTAssertTrue(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "github.com", pattern: "github.com"))
        XCTAssertTrue(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "GitHub.COM.", pattern: "github.com"))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "api.github.com", pattern: "github.com"))

        // `*.domain` wildcard matches subdomains only (never apex, never suffix confusion)
        XCTAssertTrue(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "api.github.com", pattern: "*.github.com"))
        XCTAssertTrue(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "a.b.github.com", pattern: "*.github.com"))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "github.com", pattern: "*.github.com"))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "evil-github.com", pattern: "github.com"))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "evil-github.com", pattern: "*.github.com"))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "notexample.com", pattern: "*.example.com"))

        // Rejects bare wildcards, single-label wildcards, and mid-pattern wildcards
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "example.com", pattern: "*"))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "example.com", pattern: "*."))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "example.com", pattern: "*.com"))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "a.b.com", pattern: "a.*.com"))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "", pattern: "example.com"))
        XCTAssertFalse(PluginBridgeSecurity.matchesExternalLinkDomain(hostname: "example.com", pattern: ""))

        let allowed = ["example.com", "*.github.com"]

        // Valid http / https URLs on allowlisted domains pass
        if case .allowed(let url) = PluginBridgeSecurity.validateExternalUrl("https://docs.github.com/en/actions", allowedDomains: allowed) {
            XCTAssertEqual(url.host, "docs.github.com")
        } else {
            XCTFail("Expected https://docs.github.com to be allowed")
        }

        if case .allowed(let url) = PluginBridgeSecurity.validateExternalUrl("http://example.com/path?q=1", allowedDomains: allowed) {
            XCTAssertEqual(url.host, "example.com")
        } else {
            XCTFail("Expected http://example.com to be allowed")
        }

        // Dangerous schemes rejected unconditionally
        for badUrl in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "ftp://example.com/archive.tar",
            "tel:+15551234567",
        ] {
            if case .denied(let code, _) = PluginBridgeSecurity.validateExternalUrl(badUrl, allowedDomains: ["*", "example.com"]) {
                XCTAssertEqual(code, "PERMISSION_DENIED", "Expected PERMISSION_DENIED for \(badUrl)")
            } else {
                XCTFail("Expected \(badUrl) to be denied")
            }
        }

        // Suffix confusion & non-allowlisted domains rejected
        for blockedUrl in [
            "https://evil-example.com/phish",
            "https://github.com/apex-not-matching-wildcard",
            "https://evil-github.com/steal",
        ] {
            if case .denied(let code, _) = PluginBridgeSecurity.validateExternalUrl(blockedUrl, allowedDomains: allowed) {
                XCTAssertEqual(code, "PERMISSION_DENIED", "Expected PERMISSION_DENIED for \(blockedUrl)")
            } else {
                XCTFail("Expected \(blockedUrl) to be denied")
            }
        }

        // Empty URL rejected
        if case .denied(let code, _) = PluginBridgeSecurity.validateExternalUrl("   ", allowedDomains: allowed) {
            XCTAssertEqual(code, "INVALID_PARAMS")
        } else {
            XCTFail("Expected empty URL to fail with INVALID_PARAMS")
        }
    }

    // MARK: - 3. Host Actions Allowlist & ChannelToken Validation

    func testHostActionAllowlistAndChannelTokenValidation() {
        let allowed = ["nav.openWorkstream", "ui.toast", "ui.copyText"]
        XCTAssertTrue(PluginBridgeSecurity.isHostActionAllowed("ui.toast", allowedHostActions: allowed))
        XCTAssertTrue(PluginBridgeSecurity.isHostActionAllowed("  nav.openWorkstream ", allowedHostActions: allowed))
        XCTAssertFalse(PluginBridgeSecurity.isHostActionAllowed("session.createAndSend", allowedHostActions: allowed))
        XCTAssertFalse(PluginBridgeSecurity.isHostActionAllowed("", allowedHostActions: allowed))
        XCTAssertFalse(PluginBridgeSecurity.isHostActionAllowed("ui.toast", allowedHostActions: []))

        let token = PluginBridgeSecurity.generateChannelToken()
        XCTAssertEqual(token.count, 48)
        let token2 = PluginBridgeSecurity.generateChannelToken()
        XCTAssertNotEqual(token, token2)

        let validPayload: JSONValue = .object([
            "protocol": .string(PluginBridgeSecurity.rpcProtocol),
            "kind": .string("rpc_request"),
            "channelToken": .string(token),
            "reqId": .string("rpc_1_1798800000000"),
            "method": .string("getData"),
            "params": .object(["sourceId": .string("items"), "refresh": .bool(true)]),
        ])
        let parsed = PluginBridgeSecurity.validateIncomingRpcPayload(validPayload, expectedToken: token)
        XCTAssertEqual(parsed?.reqId, "rpc_1_1798800000000")
        XCTAssertEqual(parsed?.method, "getData")
        XCTAssertEqual(parsed?.params["sourceId"]?.stringValue, "items")
        XCTAssertEqual(parsed?.params["refresh"]?.boolValue, true)

        // Wrong token rejected
        XCTAssertNil(PluginBridgeSecurity.validateIncomingRpcPayload(validPayload, expectedToken: token2))
        XCTAssertNil(PluginBridgeSecurity.validateIncomingRpcPayload(validPayload, expectedToken: ""))

        // Wrong protocol rejected
        let wrongProto: JSONValue = .object([
            "protocol": .string("other-proto"),
            "kind": .string("rpc_request"),
            "channelToken": .string(token),
            "reqId": .string("rpc_1"),
            "method": .string("getData"),
        ])
        XCTAssertNil(PluginBridgeSecurity.validateIncomingRpcPayload(wrongProto, expectedToken: token))

        // Wrong kind rejected
        let wrongKind: JSONValue = .object([
            "protocol": .string(PluginBridgeSecurity.rpcProtocol),
            "kind": .string("event"),
            "channelToken": .string(token),
            "reqId": .string("rpc_1"),
            "method": .string("getData"),
        ])
        XCTAssertNil(PluginBridgeSecurity.validateIncomingRpcPayload(wrongKind, expectedToken: token))

        // Missing or oversized reqId / method rejected
        let emptyReqId: JSONValue = .object([
            "protocol": .string(PluginBridgeSecurity.rpcProtocol),
            "kind": .string("rpc_request"),
            "channelToken": .string(token),
            "reqId": .string(""),
            "method": .string("getData"),
        ])
        XCTAssertNil(PluginBridgeSecurity.validateIncomingRpcPayload(emptyReqId, expectedToken: token))

        let oversizedMethod: JSONValue = .object([
            "protocol": .string(PluginBridgeSecurity.rpcProtocol),
            "kind": .string("rpc_request"),
            "channelToken": .string(token),
            "reqId": .string("rpc_2"),
            "method": .string(String(repeating: "m", count: 65)),
        ])
        XCTAssertNil(PluginBridgeSecurity.validateIncomingRpcPayload(oversizedMethod, expectedToken: token))

        // Bridge object conversion preserves booleans vs numbers cleanly
        let bridgeParams: [String: Any] = [
            "key": "flag",
            "value": NSNumber(value: true),
            "count": NSNumber(value: 7),
        ]
        let bridgeDict: [String: Any] = [
            "protocol": PluginBridgeSecurity.rpcProtocol,
            "kind": "rpc_request",
            "channelToken": token,
            "reqId": "rpc_bridge_1",
            "method": "storage.set",
            "params": bridgeParams,
        ]
        let fromBridge = PluginBridgeSecurity.validateIncomingRpcBody(bridgeDict, expectedToken: token)
        XCTAssertEqual(fromBridge?.reqId, "rpc_bridge_1")
        XCTAssertEqual(fromBridge?.params["value"]?.boolValue, true)
        XCTAssertEqual(fromBridge?.params["count"]?.intValue, 7)
    }

    func testBootstrapUserScriptAndSafeInlineJsonEscaping() {
        let ctx = PluginSurfaceContext(
            pluginId: "sprint-board",
            surfaceId: "board",
            slot: "workstreams.tab",
            theme: .light,
            isMobile: true,
            workstreamId: "ws_42",
            config: ["tag": .string("</script><script>alert(1)</script>")],
            sources: [PluginSurfaceContextSource(id: "items", kind: "nous_query")]
        )
        let script = PluginBridgeSecurity.buildBootstrapUserScript(
            channelToken: "tok_abc123",
            initialContext: ctx,
            theme: .light
        )
        XCTAssertTrue(script.contains("window.webkit.messageHandlers"))
        XCTAssertTrue(script.contains("nousPluginRpc"))
        XCTAssertTrue(script.contains("Object.defineProperty(window, \"nous\""))
        XCTAssertFalse(script.contains("</script>"))
        XCTAssertTrue(script.contains("\\u003c/script\\u003e"))
    }

    // MARK: - 4. Codable Decoding of Plugin REST Payloads

    func testDecodePluginListResponseAndCatalogSorting() throws {
        let json = """
        {
          "pluginsDir": "/var/lib/nous/plugins",
          "generatedAt": 1798800001000,
          "plugins": [
            {
              "id": "zeta-board",
              "name": "Zeta Board",
              "version": "1.2.0",
              "description": "Custom workstream dashboard",
              "icon": "kanban",
              "status": "enabled",
              "error": null,
              "enabled": true,
              "approved": true,
              "permissionsHash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
              "approvedPermissionsHash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
              "permissions": {
                "hostActions": ["nav.openWorkstream", "ui.toast"],
                "execNodes": ["node-1"],
                "execCommands": ["gh"],
                "httpDomains": ["api.github.com"],
                "externalLinkDomains": ["github.com", "*.github.com"]
              },
              "surfaces": [
                {
                  "id": "main",
                  "title": "Zeta Kanban",
                  "slot": "workstreams.tab",
                  "entry": "ui/index.html",
                  "defaultOrder": 20,
                  "allowSetAsSlotDefault": true,
                  "mobileMode": "webview",
                  "icon": "kanban"
                },
                {
                  "id": "ws-panel",
                  "title": "PR Checks",
                  "slot": "workstream.subtab",
                  "entry": "ui/subtab.html",
                  "defaultOrder": 5
                }
              ],
              "dataSources": [
                { "id": "workstreams", "kind": "nous_query", "query": "workstreams.active_with_sessions" }
              ],
              "actions": [],
              "config": { "compact": true },
              "slotDefaults": { "workstreams.tab": "main" },
              "summaryBadges": [
                { "label": "Blocked", "count": 2, "tone": "danger" },
                { "label": "In Review", "count": 5, "tone": "warn" }
              ],
              "configSchema": null,
              "installedAt": 1798700000000,
              "updatedAt": 1798800000000
            },
            {
              "id": "alpha-alerts",
              "name": "Alpha Alerts",
              "version": "0.1.0",
              "description": "Summary alerts",
              "icon": "bell",
              "status": "pending_approval",
              "error": null,
              "enabled": false,
              "approved": false,
              "permissionsHash": "fedcba9876543210fedcba9876543210",
              "approvedPermissionsHash": null,
              "permissions": {
                "hostActions": ["ui.toast"],
                "execNodes": [],
                "execCommands": [],
                "httpDomains": [],
                "externalLinkDomains": []
              },
              "surfaces": [
                {
                  "id": "alerts",
                  "title": "Alpha Summary",
                  "slot": "workstreams.tab",
                  "entry": "ui/alerts.html",
                  "defaultOrder": 10,
                  "mobileMode": "summary_only"
                }
              ],
              "dataSources": [],
              "actions": [],
              "config": {},
              "slotDefaults": {},
              "summaryBadges": [
                { "label": "Healthy", "tone": "ok" }
              ],
              "configSchema": null,
              "installedAt": 1798700000000,
              "updatedAt": 1798750000000
            },
            {
              "id": "broken-plugin",
              "name": "Broken Plugin",
              "version": null,
              "description": null,
              "icon": null,
              "status": "invalid",
              "error": "Invalid manifest JSON",
              "enabled": false,
              "approved": false,
              "permissionsHash": null,
              "approvedPermissionsHash": null,
              "permissions": null,
              "surfaces": [
                {
                  "id": "bad",
                  "title": "Should Be Excluded",
                  "slot": "workstreams.tab",
                  "entry": "ui/bad.html",
                  "defaultOrder": 1
                }
              ],
              "dataSources": [],
              "actions": [],
              "config": {},
              "slotDefaults": {},
              "summaryBadges": [],
              "configSchema": null,
              "installedAt": null,
              "updatedAt": null
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(PluginListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.plugins.count, 3)
        XCTAssertEqual(decoded.pluginsDir, "/var/lib/nous/plugins")
        XCTAssertFalse(decoded.unsupportedByHub)

        let zeta = try XCTUnwrap(decoded.plugins.first(where: { $0.id == "zeta-board" }))
        XCTAssertEqual(zeta.status, .enabled)
        XCTAssertEqual(zeta.summaryBadges.count, 2)
        XCTAssertEqual(zeta.summaryBadges[0].tone, .danger)
        XCTAssertEqual(zeta.summaryBadges[0].count, 2)
        XCTAssertEqual(zeta.permissions?.externalLinkDomains, ["github.com", "*.github.com"])
        XCTAssertEqual(zeta.truncatedPermissionsHash, "0123456789ab…cdef")

        // `workstreams.tab` discovery excludes `invalid` and sorts by `defaultOrder` ascending
        let workstreamsEntries = PluginCatalogHelper.workstreamsTabSurfaces(from: decoded.plugins)
        XCTAssertEqual(workstreamsEntries.count, 2)
        XCTAssertEqual(workstreamsEntries[0].plugin.id, "alpha-alerts")
        XCTAssertTrue(workstreamsEntries[0].isPendingApproval)
        XCTAssertEqual(workstreamsEntries[0].surface.effectiveMobileMode, .summaryOnly)
        XCTAssertEqual(workstreamsEntries[1].plugin.id, "zeta-board")
        XCTAssertTrue(workstreamsEntries[1].isEnabled)
        XCTAssertTrue(workstreamsEntries[1].isDefault)
        XCTAssertEqual(workstreamsEntries[1].surface.effectiveMobileMode, .webview)

        // `workstream.subtab` discovery returns only enabled subtab surfaces
        let subtabEntries = PluginCatalogHelper.workstreamSubtabSurfaces(from: decoded.plugins)
        XCTAssertEqual(subtabEntries.count, 1)
        XCTAssertEqual(subtabEntries[0].plugin.id, "zeta-board")
        XCTAssertEqual(subtabEntries[0].surface.id, "ws-panel")
    }

    func testDecodePluginSnapshotAndBundleAndKvResponses() throws {
        let snapshotJson = """
        {
          "pluginId": "zeta-board",
          "sourceId": "workstreams",
          "scopeKey": "ws_1",
          "status": "ok",
          "payload": { "items": [{ "id": "item_1", "count": 3 }] },
          "summary": [{ "label": "Open", "count": 3, "tone": "accent" }],
          "error": null,
          "fetchedAt": 1798800010000,
          "expiresAt": 1798800070000,
          "durationMs": 42,
          "stale": false,
          "staleReason": null,
          "refreshing": false
        }
        """
        let snap = try JSONDecoder().decode(PluginSnapshotResponse.self, from: Data(snapshotJson.utf8))
        XCTAssertEqual(snap.pluginId, "zeta-board")
        XCTAssertEqual(snap.sourceId, "workstreams")
        XCTAssertEqual(snap.scopeKey, "ws_1")
        XCTAssertEqual(snap.status, .ok)
        XCTAssertEqual(snap.durationMs, 42)
        XCTAssertFalse(snap.stale)
        XCTAssertEqual(snap.summary?.first?.label, "Open")
        XCTAssertEqual(snap.summary?.first?.tone, .accent)
        XCTAssertEqual(snap.payload?["items"]?.arrayValue?.first?["id"]?.stringValue, "item_1")

        let bundleJson = """
        {
          "pluginId": "zeta-board",
          "surfaceId": "main",
          "slot": "workstreams.tab",
          "title": "Zeta Kanban",
          "entry": "ui/index.html",
          "version": "1.2.0",
          "permissionsHash": "abc123",
          "externalLinkDomains": ["github.com"],
          "html": "<div>Hello Plugin</div>",
          "sha256": "deadbeef",
          "fetchedAt": 1798800020000
        }
        """
        let bundle = try JSONDecoder().decode(PluginSurfaceBundleResponse.self, from: Data(bundleJson.utf8))
        XCTAssertEqual(bundle.pluginId, "zeta-board")
        XCTAssertEqual(bundle.surfaceId, "main")
        XCTAssertEqual(bundle.slot, .workstreamsTab)
        XCTAssertEqual(bundle.externalLinkDomains, ["github.com"])
        XCTAssertEqual(bundle.html, "<div>Hello Plugin</div>")
        XCTAssertEqual(bundle.sha256, "deadbeef")

        let kvJson = """
        {
          "pluginId": "zeta-board",
          "key": "filter_state",
          "found": true,
          "value": { "showArchived": false },
          "updatedAt": 1798800030000
        }
        """
        let kv = try JSONDecoder().decode(PluginKvResponse.self, from: Data(kvJson.utf8))
        XCTAssertTrue(kv.found)
        XCTAssertEqual(kv.key, "filter_state")
        XCTAssertEqual(kv.value?["showArchived"]?.boolValue, false)
        XCTAssertEqual(kv.updatedAt, 1798800030000)
    }

    // MARK: - 5. HubAPIClient REST Contract & Real-Time `/ws/ui` Dispatch

    func testHubApiClientPluginEndpointsAndWsDispatch() async throws {
        let transport = MockPluginTransport { method, path, _, _ in
            if method == "GET" && path == "/api/v1/plugins" {
                let body = """
                {"plugins":[],"pluginsDir":"/tmp/plugins","generatedAt":1798800000000}
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            if method == "POST" && path == "/api/v1/plugins/my-plugin/approve" {
                let body = """
                {"ok":true,"plugin":{"id":"my-plugin","name":"My Plugin","status":"enabled","enabled":true,"approved":true,"surfaces":[],"dataSources":[],"actions":[],"config":{},"slotDefaults":{},"summaryBadges":[]}}
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            if method == "PATCH" && path == "/api/v1/plugins/my-plugin/state" {
                let body = """
                {"ok":true,"plugin":{"id":"my-plugin","name":"My Plugin","status":"disabled","enabled":false,"approved":true,"surfaces":[],"dataSources":[],"actions":[],"config":{},"slotDefaults":{},"summaryBadges":[]}}
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            if method == "GET" && path.hasPrefix("/api/v1/plugins/my-plugin/sources/items") {
                let body = """
                {"pluginId":"my-plugin","sourceId":"items","scopeKey":"ws_9","status":"ok","payload":{"ok":true},"summary":[{"label":"Ready","count":1,"tone":"ok"}],"error":null,"fetchedAt":1798800001000,"expiresAt":null,"durationMs":12,"stale":false}
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            if method == "GET" && path == "/api/v1/plugins/my-plugin/surfaces/main/bundle" {
                let body = """
                {"pluginId":"my-plugin","surfaceId":"main","slot":"workstreams.tab","title":"Main","entry":"ui/index.html","version":"1.0.0","permissionsHash":"hash1","externalLinkDomains":[],"html":"<p>ok</p>","sha256":"sha1","fetchedAt":1798800002000}
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            if method == "PUT" && path == "/api/v1/plugins/my-plugin/kv/pref" {
                let body = """
                {"pluginId":"my-plugin","key":"pref","found":true,"value":"dark","updatedAt":1798800003000}
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            if method == "DELETE" && path == "/api/v1/plugins/my-plugin/kv/pref" {
                let body = """
                {"ok":true,"pluginId":"my-plugin","key":"pref","deleted":true}
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            if method == "GET" && path == "/api/v1/bootstrap?view=mobile" {
                let body = """
                {"serverTime":1798800000000,"latestSyncSeq":1,"bots":[],"nodes":[],"projects":[],"sessions":[],"workstreams":[],"inbox":{"items":[],"actionableCount":0}}
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            return HubHttpResponse(status: 404, headers: [:], body: Data("not found".utf8))
        }

        let client = HubAPIClient(transport: transport)
        let list = try await client.fetchPlugins()
        XCTAssertEqual(list.plugins.count, 0)

        let approved = try await client.approvePlugin(id: "my-plugin", enable: true, permissionsHash: "hash1")
        XCTAssertEqual(approved.plugin.status, .enabled)
        let approveReq = try XCTUnwrap(transport.requests.first(where: { $0.path.contains("/approve") }))
        XCTAssertTrue(approveReq.bodyText?.contains("\"permissionsHash\":\"hash1\"") == true)

        let patched = try await client.updatePluginState(id: "my-plugin", enabled: false)
        XCTAssertEqual(patched.plugin.status, .disabled)

        let snap = try await client.fetchPluginSourceSnapshot(pluginId: "my-plugin", sourceId: "items", refresh: true, scopeKey: "ws_9")
        XCTAssertEqual(snap.scopeKey, "ws_9")
        let snapReq = try XCTUnwrap(transport.requests.first(where: { $0.path.contains("/sources/items") }))
        XCTAssertTrue(snapReq.path.contains("refresh=1"))
        XCTAssertTrue(snapReq.path.contains("scopeKey=ws_9"))

        let bundle = try await client.fetchPluginSurfaceBundle(pluginId: "my-plugin", surfaceId: "main")
        XCTAssertEqual(bundle.sha256, "sha1")

        let kvSet = try await client.setPluginKv(pluginId: "my-plugin", key: "pref", value: .string("dark"))
        XCTAssertEqual(kvSet.value?.stringValue, "dark")

        let kvDel = try await client.deletePluginKv(pluginId: "my-plugin", key: "pref")
        XCTAssertTrue(kvDel.ok)

        // Verify SyncEngine dispatches `/ws/ui` `plugins_updated` & `plugin_snapshot_updated` frames
        let hub = HubProfile(
            id: "hub_plugin_ws",
            name: "Plugin Test Hub",
            profileName: "test",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_plugin_ws",
            deviceFingerprint: String(repeating: "b", count: 64),
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )
        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok_test",
            identity: nil,
            directFactory: { _, _, _ in transport }
        )
        let cache = EncryptedCacheStore(keychain: KeychainStore(backing: InMemoryKeychainBacking()))
        let delegate = await MainActor.run { RecordingPluginSyncDelegate() }
        let engine = SyncEngine(hub: hub, router: router, cacheStore: cache, delegate: delegate)

        try await engine.start()

        transport.emitWsFrame(UiWsFrame(
            scope: "durable",
            event: .object([
                "kind": .string("plugins_updated"),
                "payload": .object([
                    "action": .string("updated"),
                    "pluginId": .string("my-plugin"),
                    "updatedAt": .number(1798800050000),
                ]),
            ]),
            syncSeq: 2,
            type: nil
        ))
        transport.emitWsFrame(UiWsFrame(
            scope: "durable",
            event: .object([
                "kind": .string("plugin_snapshot_updated"),
                "payload": .object([
                    "pluginId": .string("my-plugin"),
                    "sourceId": .string("items"),
                    "scopeKey": .string(""),
                    "status": .string("ok"),
                    "fetchedAt": .number(1798800055000),
                    "summary": .array([
                        .object(["label": .string("Alerts"), "count": .number(4), "tone": .string("warn")]),
                    ]),
                ]),
            ]),
            syncSeq: 3,
            type: nil
        ))

        try await Task.sleep(for: .milliseconds(120))
        await engine.stop()

        let updatedCount = await MainActor.run { delegate.pluginsUpdatedEvents.count }
        let updatedPluginId = await MainActor.run { delegate.pluginsUpdatedEvents.first?.pluginId }
        let snapCount = await MainActor.run { delegate.snapshotUpdatedEvents.count }
        let snapBadgeCount = await MainActor.run { delegate.snapshotUpdatedEvents.first?.summary?.first?.count }
        XCTAssertEqual(updatedCount, 1)
        XCTAssertEqual(updatedPluginId, "my-plugin")
        XCTAssertEqual(snapCount, 1)
        XCTAssertEqual(snapBadgeCount, 4)
    }
}
