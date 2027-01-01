import Foundation
import XCTest
@testable import NousCore

private final class CliUpdateMockTransport: HubTransport, @unchecked Sendable {
    struct RecordedRequest: Sendable {
        let method: String
        let path: String
        let headers: [String: String]
        let body: Data?
    }

    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:4311"

    private let lock = NSLock()
    private var _requests: [RecordedRequest] = []
    private let handler: @Sendable (String, String, Data?) async throws -> HubHttpResponse

    init(handler: @escaping @Sendable (String, String, Data?) async throws -> HubHttpResponse) {
        self.handler = handler
    }

    var recordedRequests: [RecordedRequest] {
        lock.withLock { _requests }
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        lock.withLock {
            _requests.append(RecordedRequest(method: method, path: path, headers: headers, body: body))
        }
        return try await handler(method, path, body)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        UiEventStreamHandle(updateSubscription: { _, _ in }, close: {})
    }

    func uploadArtifact(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("unused")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 4 }
    func close() async {}
}

final class CliUpdateTests: XCTestCase {
    private func makeTestHub(deviceId: String = "dev_ios_1") -> HubProfile {
        HubProfile(
            id: "hub_cli_test",
            name: "CLI Test Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:4311"],
            relay: nil,
            deviceId: deviceId,
            deviceFingerprint: "dev_fp_1",
            hubFingerprint: "hub_fp_1",
            storagePolicy: .memoryOnly
        )
    }

    private func makeSyncEngine(
        hub: HubProfile? = nil,
        transport: any HubTransport
    ) -> SyncEngine {
        let profile = hub ?? makeTestHub()
        let router = SmartRouter(
            hub: profile,
            deviceToken: "tok_cli_test",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport }
        )
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-cli-update-tests-\(UUID().uuidString)", isDirectory: true)
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        return SyncEngine(hub: profile, router: router, cacheStore: cache)
    }

    // MARK: - 1. Request Encoding & Result Decoding

    func testCliUpdateRequestEncodingAndResultDecoding() throws {
        let req = CliUpdateRequest(cli: "codex", forceIfBusy: false)
        let data = try JSONEncoder().encode(req)
        let dict = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(dict["cli"] as? String, "codex")
        XCTAssertEqual(dict["forceIfBusy"] as? Bool, false)

        let forcedReq = CliUpdateRequest(cli: "claude", forceIfBusy: true)
        let forcedData = try JSONEncoder().encode(forcedReq)
        let forcedDict = try XCTUnwrap(JSONSerialization.jsonObject(with: forcedData) as? [String: Any])
        XCTAssertEqual(forcedDict["cli"] as? String, "claude")
        XCTAssertEqual(forcedDict["forceIfBusy"] as? Bool, true)

        let okJson = """
        {
          "ok": true,
          "nodeId": "node-1",
          "cli": "codex",
          "previousVersion": "0.10.0",
          "newVersion": "0.11.0",
          "verified": true,
          "command": "npm install -g @openai/codex@latest",
          "stdout": "added 1 package",
          "stderr": "",
          "exitCode": 0,
          "error": null,
          "updatedAt": 1700000000000
        }
        """
        let okResult = try JSONDecoder().decode(CliUpdateResult.self, from: Data(okJson.utf8))
        XCTAssertTrue(okResult.ok)
        XCTAssertEqual(okResult.nodeId, "node-1")
        XCTAssertEqual(okResult.cli, "codex")
        XCTAssertEqual(okResult.previousVersion, "0.10.0")
        XCTAssertEqual(okResult.newVersion, "0.11.0")
        XCTAssertTrue(okResult.verified)
        XCTAssertEqual(okResult.command, "npm install -g @openai/codex@latest")
        XCTAssertEqual(okResult.exitCode, 0)
        XCTAssertNil(okResult.error)
        XCTAssertEqual(okResult.updatedAt, 1_700_000_000_000)

        let failJson = """
        {
          "ok": false,
          "nodeId": "node-1",
          "cli": "claude",
          "previousVersion": "1.0.0",
          "newVersion": "1.0.0",
          "verified": false,
          "command": "brew upgrade --cask claude-code",
          "stdout": "",
          "stderr": "permission denied",
          "exitCode": 1,
          "error": "Upgrade command exited with code 1",
          "updatedAt": 1700000001000
        }
        """
        let failResult = try JSONDecoder().decode(CliUpdateResult.self, from: Data(failJson.utf8))
        XCTAssertFalse(failResult.ok)
        XCTAssertEqual(failResult.cli, "claude")
        XCTAssertEqual(failResult.exitCode, 1)
        XCTAssertEqual(failResult.error, "Upgrade command exited with code 1")
        XCTAssertEqual(failResult.stderr, "permission denied")
    }

    // MARK: - 2. CliVersionEntry Decoding with updatePlan & writable

    func testCliVersionEntryDecodingWithUpdatePlanAndWritable() throws {
        let json = """
        {
          "generatedAt": 1735400000000,
          "totalOutdated": 3,
          "nodes": [
            {
              "nodeId": "node-mac",
              "nodeName": "Mac Studio",
              "platform": "darwin",
              "arch": "arm64",
              "status": "ok",
              "checkedAt": 1735400000000,
              "outdatedCount": 3,
              "entries": [
                {
                  "id": "codex",
                  "displayName": "Codex CLI",
                  "category": "agent_cli",
                  "installed": true,
                  "installedVersion": "0.10.0",
                  "latestVersion": "0.11.0",
                  "status": "outdated",
                  "installSource": "npm_global",
                  "writable": true,
                  "updatePlan": {
                    "runnable": true,
                    "command": "npm install -g @openai/codex@latest"
                  },
                  "checkedAt": 1735400000000
                },
                {
                  "id": "claude",
                  "displayName": "Claude Code",
                  "category": "agent_cli",
                  "installed": true,
                  "installedVersion": "1.0.0",
                  "latestVersion": "1.1.0",
                  "status": "outdated",
                  "installSource": "homebrew_cask",
                  "writable": false,
                  "updatePlan": {
                    "runnable": false,
                    "command": "brew upgrade --cask claude-code",
                    "note": "Managed by Homebrew Cask; run manually with sudo."
                  },
                  "checkedAt": 1735400000000
                },
                {
                  "id": "legacy-cli",
                  "displayName": "Legacy Hub CLI",
                  "installed": true,
                  "installedVersion": "0.1.0",
                  "latestVersion": "0.2.0",
                  "status": "outdated"
                }
              ]
            }
          ]
        }
        """

        let fleet = try JSONDecoder().decode(FleetCliVersionsResponse.self, from: Data(json.utf8))
        let node = try XCTUnwrap(fleet.nodes.first)
        XCTAssertEqual(node.entries.count, 3)

        let codex = node.entries[0]
        XCTAssertEqual(codex.writable, true)
        XCTAssertEqual(codex.updatePlan?.runnable, true)
        XCTAssertEqual(codex.updatePlan?.command, "npm install -g @openai/codex@latest")
        XCTAssertTrue(codex.isUpdatableRemotely)

        let claude = node.entries[1]
        XCTAssertEqual(claude.writable, false)
        XCTAssertEqual(claude.updatePlan?.runnable, false)
        XCTAssertEqual(claude.updatePlan?.note, "Managed by Homebrew Cask; run manually with sudo.")
        XCTAssertFalse(claude.isUpdatableRemotely)

        // Older Hubs omit updatePlan -> remains updatable remotely
        let legacy = node.entries[2]
        XCTAssertNil(legacy.writable)
        XCTAssertNil(legacy.updatePlan)
        XCTAssertTrue(legacy.isUpdatableRemotely)

        XCTAssertEqual(node.runnableOutdatedEntries.map(\.id), ["codex", "legacy-cli"])
    }

    // MARK: - 3. HTTP Error Mapping & Batch Behavior

    func testUpdateNodeCliVersionsContinuesPastBusyInProgressAnd422() async throws {
        let transport = CliUpdateMockTransport { method, path, body in
            XCTAssertEqual(method, "POST")
            XCTAssertEqual(path, "/api/v1/nodes/node-1/cli-versions/update")
            let decoded = try JSONDecoder().decode(CliUpdateRequest.self, from: try XCTUnwrap(body))
            switch decoded.cli {
            case "codex":
                return HubHttpResponse(
                    status: 409,
                    headers: [:],
                    body: Data(#"{"error":"PROVIDER_BUSY","message":"Active session running for codex"}"#.utf8)
                )
            case "agy":
                return HubHttpResponse(
                    status: 409,
                    headers: [:],
                    body: Data(#"{"error":"CLI_UPDATE_IN_PROGRESS","message":"Already updating agy"}"#.utf8)
                )
            case "gemini":
                return HubHttpResponse(
                    status: 422,
                    headers: [:],
                    body: Data(#"{"ok":false,"nodeId":"node-1","cli":"gemini","previousVersion":"0.1.0","newVersion":"0.1.0","verified":false,"stdout":"","stderr":"EACCES","exitCode":1,"error":"Permission denied","updatedAt":1700000000000}"#.utf8)
                )
            case "claude":
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"nodeId":"node-1","cli":"claude","previousVersion":"1.0.0","newVersion":"1.2.0","verified":true,"stdout":"ok","stderr":"","exitCode":0,"error":null,"updatedAt":1700000000000}"#.utf8)
                )
            default:
                XCTFail("Unexpected cli \(decoded.cli)")
                return HubHttpResponse(status: 500, headers: [:], body: Data())
            }
        }

        let engine = makeSyncEngine(transport: transport)
        let response = try await engine.updateNodeCliVersions(
            nodeId: "node-1",
            providers: ["codex", "agy", "gemini", "claude"]
        )

        XCTAssertEqual(transport.recordedRequests.count, 4)
        XCTAssertEqual(response.succeededCount, 1)
        XCTAssertEqual(response.failedCount, 3)
        XCTAssertFalse(response.hasForbiddenScope)
        XCTAssertFalse(response.hasNodeOffline)
        XCTAssertEqual(response.busyProviders, ["codex"])
        XCTAssertEqual(response.inProgressProviders, ["agy"])
        XCTAssertEqual(response.firstErrorMessage, "Active session running for codex")

        if case .failed(let cli, let msg, let result) = response.items[2] {
            XCTAssertEqual(cli, "gemini")
            XCTAssertEqual(msg, "Permission denied")
            XCTAssertEqual(result?.exitCode, 1)
        } else {
            XCTFail("Expected .failed item for 422 response")
        }

        if case .updated(let res) = response.items[3] {
            XCTAssertEqual(res.cli, "claude")
            XCTAssertEqual(res.newVersion, "1.2.0")
        } else {
            XCTFail("Expected .updated item for claude")
        }
    }

    func testUpdateNodeCliVersionsStopsEarlyOn403ForbiddenScope() async throws {
        let transport = CliUpdateMockTransport { _, _, _ in
            HubHttpResponse(
                status: 403,
                headers: [:],
                body: Data(#"{"error":"FORBIDDEN_SCOPE","message":"Admin scope is required for POST /api/v1/nodes/node-1/cli-versions/update"}"#.utf8)
            )
        }

        let engine = makeSyncEngine(transport: transport)
        let response = try await engine.updateNodeCliVersions(
            nodeId: "node-1",
            providers: ["codex", "claude", "agy"]
        )

        // Must stop immediately after first 403 instead of hammering the Hub for remaining CLIs
        XCTAssertEqual(transport.recordedRequests.count, 1)
        XCTAssertTrue(response.hasForbiddenScope)
        XCTAssertEqual(response.succeededCount, 0)
        XCTAssertEqual(response.failedCount, 1)
        XCTAssertEqual(
            response.firstErrorMessage,
            "Admin scope is required for POST /api/v1/nodes/node-1/cli-versions/update"
        )
    }

    func testUpdateNodeCliVersionsStopsEarlyOn503NodeOffline() async throws {
        let transport = CliUpdateMockTransport { _, _, _ in
            HubHttpResponse(
                status: 503,
                headers: [:],
                body: Data(#"{"error":"NODE_OFFLINE","message":"Node \"node-1\" is offline"}"#.utf8)
            )
        }

        let engine = makeSyncEngine(transport: transport)
        let response = try await engine.updateNodeCliVersions(
            nodeId: "node-1",
            providers: ["codex", "claude"]
        )

        XCTAssertEqual(transport.recordedRequests.count, 1)
        XCTAssertTrue(response.hasNodeOffline)
        XCTAssertEqual(response.succeededCount, 0)
        XCTAssertEqual(response.failedCount, 1)
        XCTAssertEqual(response.firstErrorMessage, "Node \"node-1\" is offline")
    }

    // MARK: - 4. Device Admin Scope Helper & SyncEngine / MultiHubStore Integration

    func testDeviceAdminScopeHelperLogic() throws {
        XCTAssertTrue(DeviceMeResponse.hasAdminScope(["full", "admin"]))
        XCTAssertTrue(DeviceMeResponse.hasAdminScope(["admin"]))
        XCTAssertTrue(DeviceMeResponse.hasAdminScope([" ADMIN "]))
        XCTAssertFalse(DeviceMeResponse.hasAdminScope(["full"]))
        XCTAssertFalse(DeviceMeResponse.hasAdminScope(["read_only"]))
        XCTAssertFalse(DeviceMeResponse.hasAdminScope([]))

        let meFullJson = """
        {
          "kind": "device",
          "device": {
            "deviceId": "dev_1",
            "label": "iPhone",
            "platform": "ios",
            "publicKeyPem": "pem",
            "fingerprint": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "scopes": ["full"],
            "status": "active",
            "pairedAt": 1700000000000
          },
          "scopes": ["full"]
        }
        """
        let meFull = try JSONDecoder().decode(DeviceMeResponse.self, from: Data(meFullJson.utf8))
        XCTAssertEqual(meFull.effectiveScopes, ["full"])
        XCTAssertFalse(meFull.hasAdminScope)

        let meAdminJson = """
        {
          "kind": "device",
          "device": {
            "deviceId": "dev_2",
            "scopes": ["full", "admin"]
          },
          "scopes": ["full", "admin"]
        }
        """
        let meAdmin = try JSONDecoder().decode(DeviceMeResponse.self, from: Data(meAdminJson.utf8))
        XCTAssertEqual(meAdmin.effectiveScopes, ["full", "admin"])
        XCTAssertTrue(meAdmin.hasAdminScope)
    }

    func testSyncEngineFetchDeviceMePopulatesActiveDeviceScopes() async throws {
        let transport = CliUpdateMockTransport { method, path, _ in
            XCTAssertEqual(method, "GET")
            XCTAssertEqual(path, "/api/v1/devices/me")
            return HubHttpResponse(
                status: 200,
                headers: [:],
                body: Data(#"{"kind":"device","device":{"deviceId":"dev_ios_1","scopes":["full"]},"scopes":["full"]}"#.utf8)
            )
        }

        let engine = makeSyncEngine(transport: transport)
        let beforeScopes = await engine.activeDeviceScopes
        let beforeAdmin = await engine.activeDeviceHasAdminScope
        XCTAssertNil(beforeScopes)
        XCTAssertNil(beforeAdmin)

        let fetched = await engine.refreshActiveDeviceScopes()
        XCTAssertEqual(fetched, ["full"])
        let afterAdmin = await engine.activeDeviceHasAdminScope
        XCTAssertEqual(afterAdmin, false)
    }

    @MainActor
    func testMultiHubStoreBiometricGuardAndScopeSync() async throws {
        let transport = CliUpdateMockTransport { method, path, body in
            if method == "GET" && path == "/api/v1/devices/me" {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"kind":"device","device":{"deviceId":"dev_ios_1","scopes":["full","admin"]},"scopes":["full","admin"]}"#.utf8)
                )
            }
            if method == "POST" && path == "/api/v1/nodes/node-1/cli-versions/update" {
                let req = try JSONDecoder().decode(CliUpdateRequest.self, from: try XCTUnwrap(body))
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"nodeId":"node-1","cli":"\#(req.cli)","previousVersion":"0.10.0","newVersion":"0.11.0","verified":true,"stdout":"ok","stderr":"","exitCode":0,"updatedAt":1700000000000}"#.utf8)
                )
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"ok":true}"#.utf8))
        }

        let suiteName = "nous.cli-update-test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let cancelledStore = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            biometricGuard: BiometricGuard { _ in .cancelled },
            userDefaults: defaults
        )
        cancelledStore.activeEngine = makeSyncEngine(transport: transport)

        do {
            _ = try await cancelledStore.updateNodeCliVersions(nodeId: "node-1", providers: ["codex"])
            XCTFail("Expected biometricCancelled when BiometricGuard rejects")
        } catch CliUpdateError.biometricCancelled {
            XCTAssertTrue(transport.recordedRequests.isEmpty, "Cancelled biometric prompt must not hit network")
        }

        let authedStore = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            biometricGuard: BiometricGuard { _ in .authenticated },
            userDefaults: defaults
        )
        authedStore.activeEngine = makeSyncEngine(transport: transport)

        let scopes = await authedStore.refreshActiveDeviceScopes()
        XCTAssertEqual(scopes, ["full", "admin"])
        XCTAssertEqual(authedStore.activeDeviceHasAdminScope, true)

        let res = try await authedStore.updateNodeCliVersions(nodeId: "node-1", providers: ["codex"])
        XCTAssertTrue(res.allSucceeded)
        XCTAssertEqual(res.succeededCount, 1)
    }
}
