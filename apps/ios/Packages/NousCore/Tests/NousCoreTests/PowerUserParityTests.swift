import Foundation
import XCTest
@testable import NousCore

private final class MockParityTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:8787"

    private let lock = NSLock()
    private var _recordedRequests: [(method: String, path: String, body: String?)] = []
    private let handler: @Sendable (String, String, Data?) throws -> HubHttpResponse

    var recordedRequests: [(method: String, path: String, body: String?)] {
        lock.withLock { _recordedRequests }
    }

    init(handler: @escaping @Sendable (String, String, Data?) throws -> HubHttpResponse) {
        self.handler = handler
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let bodyStr = body.flatMap { String(data: $0, encoding: .utf8) }
        lock.withLock {
            _recordedRequests.append((method, path, bodyStr))
        }
        return try handler(method, path, body)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        UiEventStreamHandle(updateSubscription: { _, _ in }, close: {})
    }

    func uploadArtifact(data: Data, mimeType: String, sessionId: String?, filename: String?) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("Unused in test")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 4 }
    func close() async {}
}

private final class AtomicInt: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Int = 0

    func incrementAndGet() -> Int {
        lock.withLock {
            _value += 1
            return _value
        }
    }

    var value: Int {
        lock.withLock { _value }
    }
}

final class PowerUserParityTests: XCTestCase {
    private func makeTestHub() -> HubProfile {
        HubProfile(
            id: "hub_parity_test",
            name: "Parity Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_parity_1",
            deviceFingerprint: "dev_fp_1",
            hubFingerprint: "hub_fp_1",
            storagePolicy: .memoryOnly
        )
    }

    private func makeSyncEngine(
        transportFactory: @escaping @Sendable () -> any HubTransport
    ) -> SyncEngine {
        let hub = makeTestHub()
        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok_test",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transportFactory() }
        )
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-parity-tests-\(UUID().uuidString)", isDirectory: true)
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        return SyncEngine(hub: hub, router: router, cacheStore: cache)
    }

    // MARK: - 1. Exact Hub JSON Decoding: Diff & Checkpoints

    func testDecodeSessionDiffWorkingTreeAndVsBaseFixturesAndTruncation() throws {
        let unifiedDiff = """
        diff --git a/Sources/App.swift b/Sources/App.swift
        index 1111111..2222222 100644
        --- a/Sources/App.swift
        +++ b/Sources/App.swift
        @@ -10,4 +10,5 @@ struct App {
             let a = 1
        -    let b = 2
        +    let b = 3
        +    let c = 4
         }
        diff --git a/Sources/NewFile.swift b/Sources/NewFile.swift
        new file mode 100644
        --- /dev/null
        +++ b/Sources/NewFile.swift
        @@ -0,0 +1,2 @@
        +import Foundation
        +struct Added {}
        diff --git a/Sources/OldName.swift b/Sources/NewName.swift
        similarity index 90%
        rename from Sources/OldName.swift
        rename to Sources/NewName.swift
        --- a/Sources/OldName.swift
        +++ b/Sources/NewName.swift
        @@ -1 +1 @@
        -let x = 1
        +let x = 2
        diff --git a/Assets/logo.png b/Assets/logo.png
        Binary files a/Assets/logo.png and b/Assets/logo.png differ
        diff --git a/Sources/Removed.swift b/Sources/Removed.swift
        deleted file mode 100644
        --- a/Sources/Removed.swift
        +++ /dev/null
        @@ -1,2 +0,0 @@
        -let dead = true
        -let unused = 0
        """

        let payload: [String: Any] = [
            "diff": unifiedDiff,
            "mode": "vs_base",
            "baseRef": "origin/main",
            "mergeBaseOid": "68a2f6d9a1b2c3",
            "truncated": false,
            "worktreePath": "/workspace/repo/.worktrees/feat-test",
            "nodeId": "node_local",
        ]
        let data = try JSONSerialization.data(withJSONObject: payload)
        let decoded = try JSONDecoder().decode(SessionDiffResponse.self, from: data)

        XCTAssertEqual(decoded.mode, .vsBase)
        XCTAssertEqual(decoded.baseRef, "origin/main")
        XCTAssertEqual(decoded.mergeBaseOid, "68a2f6d9a1b2c3")
        XCTAssertEqual(decoded.files.count, 5)

        XCTAssertEqual(decoded.files[0].path, "Sources/App.swift")
        XCTAssertEqual(decoded.files[0].status, .modified)
        XCTAssertEqual(decoded.files[0].addedLines, 2)
        XCTAssertEqual(decoded.files[0].removedLines, 1)
        XCTAssertEqual(decoded.files[0].hunks.count, 1)
        XCTAssertEqual(decoded.files[0].hunks[0].oldStart, 10)
        XCTAssertEqual(decoded.files[0].hunks[0].newStart, 10)

        XCTAssertEqual(decoded.files[1].path, "Sources/NewFile.swift")
        XCTAssertEqual(decoded.files[1].status, .added)
        XCTAssertEqual(decoded.files[1].addedLines, 2)

        XCTAssertEqual(decoded.files[2].path, "Sources/NewName.swift")
        XCTAssertEqual(decoded.files[2].oldPath, "Sources/OldName.swift")
        XCTAssertEqual(decoded.files[2].status, .renamed)

        XCTAssertEqual(decoded.files[3].path, "Assets/logo.png")
        XCTAssertTrue(decoded.files[3].isBinary)

        XCTAssertEqual(decoded.files[4].path, "Sources/Removed.swift")
        XCTAssertEqual(decoded.files[4].status, .deleted)
        XCTAssertEqual(decoded.files[4].removedLines, 2)

        XCTAssertEqual(decoded.totalAdded, 5)
        XCTAssertEqual(decoded.totalRemoved, 4)

        // Memory-safe truncation cap on huge files
        var hugeLines = ["diff --git a/Big.txt b/Big.txt", "--- a/Big.txt", "+++ b/Big.txt", "@@ -1,0 +1,500 @@"]
        for i in 1...500 { hugeLines.append("+line \(i)") }
        let hugeFiles = UnifiedDiffParser.parseFiles(from: hugeLines.joined(separator: "\n"), maxLinesPerFile: 50)
        XCTAssertEqual(hugeFiles.count, 1)
        XCTAssertTrue(hugeFiles[0].truncated)
        XCTAssertEqual(hugeFiles[0].addedLines, 500)
        XCTAssertEqual(hugeFiles[0].hunks.first?.lines.count, 50)

        // Forward-compatible unknown diff mode
        let futureJson = #"{"diff":"","mode":"future_three_way_diff"}"#
        let futureDecoded = try JSONDecoder().decode(SessionDiffResponse.self, from: Data(futureJson.utf8))
        XCTAssertEqual(futureDecoded.mode, .unknown)
    }

    func testDecodeCheckpointsFixtures() throws {
        let json = """
        {
          "checkpoints": [
            { "turnIndex": 1, "refName": "refs/agentos/checkpoints/sess_1/turn/1", "commitOid": "abcdef1234567890" },
            { "turnIndex": 2, "refName": "refs/agentos/checkpoints/sess_1/turn/2", "oid": "1234567890abcdef", "createdAt": 1735400000000, "summary": "Completed parser" }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(SessionCheckpointsResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.checkpoints.count, 2)
        XCTAssertEqual(decoded.checkpoints[0].shortOid, "abcdef1")
        XCTAssertEqual(decoded.checkpoints[1].shortOid, "1234567")
        XCTAssertEqual(decoded.checkpoints[1].summary, "Completed parser")
    }

    // MARK: - 2. Exact Hub JSON Decoding: Provider Quota (Built-in + Custom), Budgets & CLI Versions

    func testDecodeProviderQuotaWithCustomProvidersAndForwardCompatEnums() throws {
        let json = """
        {
          "generatedAt": 1735400000000,
          "policy": {
            "claudeOAuthManualCheckEnabled": false,
            "backgroundRefreshMinIntervalMs": 900000,
            "freshnessTtlMs": 300000
          },
          "readings": [
            {
              "nodeId": "node_mac_1",
              "nodeName": "Mac Studio",
              "scope": "node",
              "provider": "codex",
              "displayName": "Codex CLI",
              "status": "ok",
              "source": "official_cli",
              "planType": "Plus",
              "windows": [
                {
                  "id": "5h",
                  "label": "5h Rolling",
                  "windowMinutes": 300,
                  "usedPercent": 35.5,
                  "remainingPercent": 64.5,
                  "resetsAtMs": 1735410000000,
                  "exhausted": false
                }
              ],
              "buckets": [],
              "fetchedAt": 1735400000000,
              "stale": false
            },
            {
              "nodeId": "hub",
              "scope": "hub",
              "provider": "my-custom-api",
              "displayName": "Custom Gateway Quota",
              "status": "ok",
              "source": "custom_api",
              "windows": [
                {
                  "id": "credits",
                  "label": "Monthly Credits",
                  "remainingAmount": 25.0,
                  "limitAmount": 100.0,
                  "unit": "USD",
                  "exhausted": false
                }
              ],
              "buckets": [],
              "extraUsage": {
                "available": true,
                "balance": 12.5,
                "currency": "USD"
              },
              "fetchedAt": 1735400000000,
              "stale": false
            },
            {
              "nodeId": "node_linux_1",
              "provider": "future-provider",
              "displayName": "Future Provider",
              "status": "some_future_status",
              "source": "some_future_source",
              "windows": [],
              "buckets": [
                {
                  "id": "b_pro",
                  "name": "Pro Models",
                  "window": "24h",
                  "remainingPercent": 15,
                  "exhausted": false
                }
              ],
              "fetchedAt": 1735400000000,
              "stale": true
            }
          ],
          "nodeStatuses": [
            { "nodeId": "node_mac_1", "nodeName": "Mac Studio", "status": "ok" }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(ProviderQuotaResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.readings.count, 3)
        XCTAssertEqual(decoded.policy?.claudeOAuthManualCheckEnabled, false)

        let codex = decoded.readings[0]
        XCTAssertFalse(codex.source.isCustom)
        XCTAssertEqual(codex.windows[0].effectiveUsedPercent ?? -1, 35.5, accuracy: 0.01)
        XCTAssertEqual(codex.windows[0].effectiveRemainingPercent ?? -1, 64.5, accuracy: 0.01)

        let custom = decoded.readings[1]
        XCTAssertTrue(custom.source.isCustom)
        XCTAssertEqual(custom.windows[0].effectiveUsedPercent ?? -1, 75.0, accuracy: 0.01)
        XCTAssertEqual(custom.extraUsage?.balance, 12.5)

        let future = decoded.readings[2]
        XCTAssertEqual(future.status, .unknown)
        XCTAssertEqual(future.source, .unknown)
        XCTAssertEqual(future.displayWindows.count, 1)
        XCTAssertEqual(future.displayWindows[0].effectiveUsedPercent ?? -1, 85.0, accuracy: 0.01)
    }

    func testDecodeCostBudgetsAndCliVersionsFixtures() throws {
        let budgetJson = """
        {
          "generatedAt": 1735400000000,
          "totalDailySpendUsd": 4.25,
          "totalMonthlySpendUsd": 67.80,
          "budgets": [
            {
              "id": "b_1",
              "scopeType": "global",
              "scopeId": null,
              "scopeLabel": "Global",
              "window": "daily",
              "softWarnUsd": 5.0,
              "hardLimitUsd": 10.0,
              "action": "block",
              "enabled": true,
              "currentSpendUsd": 4.25,
              "windowStartAt": 1735344000000,
              "windowEndAt": 1735430400000,
              "softWarnReached": false,
              "hardLimitReached": false,
              "utilizationPct": 42.5,
              "createdAt": 1735000000000,
              "updatedAt": 1735400000000
            },
            {
              "id": "b_2",
              "scopeType": "future_scope",
              "scopeId": "ws_1",
              "window": "future_window",
              "hardLimitUsd": 50.0,
              "action": "future_action",
              "enabled": true,
              "currentSpendUsd": 55.0,
              "softWarnReached": true,
              "hardLimitReached": true,
              "utilizationPct": null
            }
          ]
        }
        """
        let budgets = try JSONDecoder().decode(CostBudgetStatusResponse.self, from: Data(budgetJson.utf8))
        XCTAssertEqual(budgets.totalDailySpendUsd, 4.25)
        XCTAssertEqual(budgets.budgets.count, 2)
        XCTAssertEqual(budgets.budgets[0].action, .block)
        XCTAssertEqual(budgets.budgets[1].scopeType, .unknown)
        XCTAssertEqual(budgets.budgets[1].window, .unknown)
        XCTAssertEqual(budgets.budgets[1].action, .unknown)
        XCTAssertEqual(budgets.budgets[1].effectiveUtilizationPercent, 110.0, accuracy: 0.01)

        let cliJson = """
        {
          "generatedAt": 1735400000000,
          "totalOutdated": 2,
          "nodes": [
            {
              "nodeId": "node_1",
              "nodeName": "Build Mac",
              "platform": "darwin",
              "arch": "arm64",
              "status": "ok",
              "checkedAt": 1735400000000,
              "cached": true,
              "outdatedCount": 2,
              "entries": [
                {
                  "id": "codex",
                  "displayName": "Codex CLI",
                  "category": "agent_cli",
                  "installed": true,
                  "installedVersion": "0.41.0",
                  "latestVersion": "0.44.0",
                  "status": "outdated",
                  "installSource": "npm_global",
                  "checkedAt": 1735400000000
                },
                {
                  "id": "claude",
                  "displayName": "Claude Code",
                  "category": "agent_cli",
                  "installed": true,
                  "installedVersion": "1.0.0",
                  "latestVersion": "1.2.0",
                  "status": "outdated",
                  "installSource": "homebrew_cask",
                  "checkedAt": 1735400000000
                },
                {
                  "id": "future-cli",
                  "displayName": "Future CLI",
                  "installed": true,
                  "status": "future_status"
                }
              ]
            }
          ]
        }
        """
        let cli = try JSONDecoder().decode(FleetCliVersionsResponse.self, from: Data(cliJson.utf8))
        XCTAssertEqual(cli.totalOutdated, 2)
        XCTAssertEqual(cli.nodes[0].outdatedEntries.count, 2)
        XCTAssertEqual(cli.nodes[0].entries[2].status, .unknown)
    }

    // MARK: - 3. Exact Hub JSON Decoding: Side Chats & Global Search

    func testDecodeSidechatsAndGlobalSearchFixtures() throws {
        let sidechatJson = """
        {
          "sidechats": [
            {
              "id": "sc_1",
              "parentSessionId": "sess_parent",
              "botId": "bot_1",
              "nodeId": "node_1",
              "title": "Check rate limiter behavior",
              "provider": "claude",
              "model": "claude-sonnet-4-5",
              "effort": "medium",
              "canRun": false,
              "closed": false,
              "status": "running",
              "turnCount": 2,
              "firstUserPreview": "Does it retry on 429?",
              "lastMessagePreview": "Yes, with exponential backoff.",
              "createdAt": 1735400000000,
              "updatedAt": 1735400010000
            }
          ]
        }
        """
        let scList = try JSONDecoder().decode(SidechatListResponse.self, from: Data(sidechatJson.utf8))
        XCTAssertEqual(scList.sidechats.count, 1)
        XCTAssertTrue(scList.sidechats[0].isActiveTurn)
        XCTAssertEqual(scList.sidechats[0].displayTitle, "Check rate limiter behavior")

        let searchJson = """
        {
          "hits": [
            { "type": "session", "id": "sess_1", "title": "Auth Refactor", "snippet": "OAuth token rotation", "score": 9.5, "updatedAt": 1735400000000, "sessionId": "sess_1", "botId": "bot_1" },
            { "type": "message", "id": "sess_1", "title": "Auth Refactor", "snippet": "<mark>OAuth</mark> retry fixed", "score": 8.2, "updatedAt": 1735400000000, "sessionId": "sess_1", "turnIndex": 3, "role": "assistant" },
            { "type": "workstream", "id": "ws_1", "title": "iOS Parity", "snippet": "Power-user features", "score": 7.4, "updatedAt": 1735400000000, "workstreamId": "ws_1" },
            { "type": "doc", "id": "doc_1", "title": "design.md", "snippet": "Diff viewer spec", "score": 6.8, "updatedAt": 1735400000000, "workstreamId": "ws_1", "slug": "design" },
            { "type": "future_entity", "id": "x_1", "title": "Ignored", "snippet": "", "score": 1.0, "updatedAt": 1 }
          ]
        }
        """
        let searchResp = try JSONDecoder().decode(GlobalSearchResponse.self, from: Data(searchJson.utf8))
        XCTAssertEqual(searchResp.hits.count, 5)
        // Session and message share rawId "sess_1", yet SwiftUI IDs must be strictly distinct!
        XCTAssertNotEqual(searchResp.hits[0].id, searchResp.hits[1].id)
        XCTAssertEqual(searchResp.hits[4].type, .unknown)

        let grouped = GroupedGlobalSearchResults(hits: searchResp.hits)
        XCTAssertEqual(grouped.sessions.count, 1)
        XCTAssertEqual(grouped.messages.count, 1)
        XCTAssertEqual(grouped.workstreams.count, 1)
        XCTAssertEqual(grouped.docs.count, 1)
        XCTAssertEqual(grouped.totalCount, 4)
    }

    // MARK: - 4. SyncEngine Shared Transport Reuse, Retry & 404 Graceful Degradation

    func testSyncEngine404GracefulFallbackAndGlobalSearchLegacyFallback() async throws {
        let transport = MockParityTransport { method, path, _ in
            if path.hasPrefix("/api/v1/sessions/search") {
                let legacy = """
                {
                  "hits": [
                    {
                      "sessionId": "sess_legacy",
                      "botId": "bot_1",
                      "sessionTitle": "Legacy Session",
                      "turnIndex": 4,
                      "role": "assistant",
                      "snippet": "Matched <mark>quota</mark> logic",
                      "content": "Matched quota logic"
                    }
                  ]
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(legacy.utf8))
            }
            // Simulate older Hub returning 404 for all newer power-user endpoints
            return HubHttpResponse(status: 404, headers: [:], body: Data(#"{"error":"NOT_FOUND"}"#.utf8))
        }

        let engine = makeSyncEngine { transport }

        let diff = try await engine.fetchSessionDiff(sessionId: "sess_1", mode: .workingTree)
        XCTAssertNil(diff)

        let checkpoints = try await engine.fetchSessionCheckpoints(sessionId: "sess_1")
        XCTAssertEqual(checkpoints, [])

        let quota = try await engine.fetchProviderQuota()
        XCTAssertNil(quota)

        let refreshedQuota = try await engine.refreshProviderQuota()
        XCTAssertNil(refreshedQuota)

        let budgets = try await engine.fetchCostBudgetsStatus()
        XCTAssertNil(budgets)

        let cliVersions = try await engine.fetchFleetCliVersions()
        XCTAssertNil(cliVersions)

        let sidechats = try await engine.fetchSidechats(parentSessionId: "sess_1")
        XCTAssertEqual(sidechats, [])

        // Global search hits 404 -> automatically falls back to /api/v1/sessions/search!
        let searchHits = try await engine.searchGlobal(query: "quota", limit: 20)
        XCTAssertEqual(searchHits.count, 1)
        XCTAssertEqual(searchHits[0].type, .message)
        XCTAssertEqual(searchHits[0].sessionId, "sess_legacy")
        XCTAssertEqual(searchHits[0].turnIndex, 4)

        let paths = transport.recordedRequests.map(\.path)
        XCTAssertTrue(paths.contains { $0.hasPrefix("/api/v1/search/global") })
        XCTAssertTrue(paths.contains { $0.hasPrefix("/api/v1/sessions/search") })
    }

    func testSyncEngineReusesSharedTransportAndRetriesOnMidRequestDisconnect() async throws {
        let attempts = AtomicInt()
        let transportCreateCount = AtomicInt()

        let transport = MockParityTransport { _, path, _ in
            let currentAttempt = attempts.incrementAndGet()
            // First GET simulates transient disconnect -> withTransportRetry must transparently retry!
            if currentAttempt == 1 {
                throw HubTransportError.disconnected("transient socket reset")
            }
            if path.hasPrefix("/api/v1/providers/quota") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"generatedAt":1,"readings":[],"nodeStatuses":[]}"#.utf8)
                )
            }
            if path.hasPrefix("/api/v1/sessions/sess_1/rollback") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"restored":{"skipped":false,"restoredFiles":3,"prunedCheckpoints":1}}"#.utf8)
                )
            }
            if path.hasPrefix("/api/v1/sessions/sess_1/sidechats") {
                return HubHttpResponse(
                    status: 201,
                    headers: [:],
                    body: Data(#"{"sidechat":{"id":"sc_new","parentSessionId":"sess_1","botId":"b1","nodeId":"n1","provider":"claude","model":"m1","canRun":false,"closed":false,"status":"idle","turnCount":0,"createdAt":1,"updatedAt":1}}"#.utf8)
                )
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"ok":true}"#.utf8))
        }

        let engine = makeSyncEngine {
            _ = transportCreateCount.incrementAndGet()
            return transport
        }

        let quota = try await engine.fetchProviderQuota()
        XCTAssertNotNil(quota)
        XCTAssertEqual(attempts.value, 2)

        let rollback = try await engine.restoreSessionCheckpoint(
            sessionId: "sess_1",
            targetTurnIndex: 2,
            refName: "refs/agentos/checkpoints/sess_1/turn/2",
            worktreePath: "/workspace/wt"
        )
        XCTAssertTrue(rollback.ok)
        XCTAssertEqual(rollback.restored?.restoredFiles, 3)

        let created = try await engine.createSidechat(
            parentSessionId: "sess_1",
            input: SidechatCreateInput(firstQuestion: "Quick question", canRun: false)
        )
        XCTAssertEqual(created.sidechat.id, "sc_new")

        // Verify exact POST body fields for rollback
        let rollbackReq = transport.recordedRequests.first { $0.path.contains("/rollback") }
        XCTAssertEqual(rollbackReq?.method, "POST")
        XCTAssertTrue(rollbackReq?.body?.contains(#""chatOnly":false"#) == true)
        XCTAssertTrue(rollbackReq?.body?.contains(#""refName":"refs\/agentos\/checkpoints\/sess_1\/turn\/2""#) == true || rollbackReq?.body?.contains("refs/agentos/checkpoints/sess_1/turn/2") == true)

        // All calls reused the single SmartRouter-managed transport (zero throwaway SmartRouters!)
        XCTAssertEqual(transportCreateCount.value, 1)
    }

    func testApprovalGitOrFileMutatingHeuristic() {
        let gitCommit = ApprovalRequest(
            approvalId: "a1",
            sessionId: "s1",
            toolName: "shell",
            summary: "Commit changes to feature branch",
            commandPreview: "git commit -m \"feat: parity\"",
            createdAt: 1
        )
        XCTAssertTrue(gitCommit.isLikelyGitOrFileMutating)

        let readOnlyLookup = ApprovalRequest(
            approvalId: "a2",
            sessionId: "s1",
            toolName: "http_get",
            summary: "Fetch release notes",
            commandPreview: "curl https://example.com/releases",
            createdAt: 1
        )
        XCTAssertFalse(readOnlyLookup.isLikelyGitOrFileMutating)
    }
}
