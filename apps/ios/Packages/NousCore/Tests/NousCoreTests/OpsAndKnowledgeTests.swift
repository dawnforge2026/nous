import Foundation
import XCTest
@testable import NousCore

private final class MockOpsTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:8788"

    struct RecordedRequest: Sendable {
        let method: String
        let path: String
        let bodyText: String?
    }

    private let lock = NSLock()
    private var _requests: [RecordedRequest] = []
    private var _callCount: Int = 0
    private let handler: @Sendable (Int, String, String, Data?) throws -> HubHttpResponse

    var requests: [RecordedRequest] {
        lock.withLock { _requests }
    }

    init(handler: @escaping @Sendable (Int, String, String, Data?) throws -> HubHttpResponse) {
        self.handler = handler
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let count: Int = lock.withLock {
            _callCount += 1
            let bodyText = body.flatMap { String(data: $0, encoding: .utf8) }
            _requests.append(RecordedRequest(method: method, path: path, bodyText: bodyText))
            return _callCount
        }
        return try handler(count, method, path, body)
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
        throw HubTransportError.uploadFailed("Not implemented in mock")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 4 }
    func close() async {}
}

final class OpsAndKnowledgeTests: XCTestCase {

    private func makeTestEngine(
        handler: @escaping @Sendable (Int, String, String, Data?) throws -> HubHttpResponse
    ) -> (SyncEngine, MockOpsTransport) {
        let transport = MockOpsTransport(handler: handler)
        let hub = HubProfile(
            id: "hub_test_ops",
            name: "Test Hub",
            profileName: "test",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_test_ops",
            deviceFingerprint: String(repeating: "a", count: 64),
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
        let engine = SyncEngine(hub: hub, router: router, cacheStore: cache)
        return (engine, transport)
    }

    // MARK: - 1. Forward-Compatible Codable Decoding

    func testObservatoryOverviewForwardCompatibleDecoding() throws {
        // Minimal payload with missing optional fields and an unknown range enum
        let minimalJson = """
        {
          "generatedAt": 1798400000000,
          "filters": { "range": "90d" },
          "tokens": {
            "totalInput": 120000,
            "totalCached": 90000,
            "totalOutput": 30000,
            "cacheHitRatio": 0.75,
            "estimatedCostUsd": 1.425
          },
          "sessions": { "total": 8, "byStatus": { "running": 2, "error": 1 } },
          "jobs": { "total": 24, "byState": { "running": 3, "failed": 2, "completed": 19 } }
        }
        """
        let overview = try JSONDecoder().decode(ObservatoryOverview.self, from: Data(minimalJson.utf8))
        XCTAssertEqual(overview.filters?.range, .unknown("90d"))
        XCTAssertEqual(overview.tokens.totalTokens, 150_000)
        XCTAssertEqual(overview.tokens.cacheHitPercent, 75)
        XCTAssertEqual(overview.formattedEstimatedCost, "$1.43")
        XCTAssertEqual(overview.activeTurnsCount, 3)
        XCTAssertEqual(overview.failedTurnsCount, 2)
        XCTAssertTrue(overview.byBot.isEmpty)

        // Completely empty object should decode safely with defaults
        let emptyOverview = try JSONDecoder().decode(ObservatoryOverview.self, from: Data("{}".utf8))
        XCTAssertEqual(emptyOverview.tokens.totalTokens, 0)
        XCTAssertEqual(emptyOverview.formattedEstimatedCost, "—")
        XCTAssertEqual(emptyOverview.activeTurnsCount, 0)
        XCTAssertEqual(emptyOverview.failedTurnsCount, 0)
    }

    func testAnomalyForwardCompatibleDecodingWithUnknownEnums() throws {
        let json = """
        {
          "generatedAt": 1798400000000,
          "anomalies": [
            {
              "id": "anom_future_1",
              "kind": "FUTURE_NEW_DETECTOR",
              "severity": "catastrophic",
              "status": "escalated",
              "title": "Future anomaly kind",
              "summary": "Detected by newer Hub version",
              "occurrenceCount": 4,
              "sessionId": "sess_123"
            },
            {
              "id": "anom_minimal_2",
              "kind": "CACHE_COLLAPSE",
              "severity": "critical",
              "status": "open",
              "title": "Prompt cache collapse"
            }
          ]
        }
        """
        let response = try JSONDecoder().decode(AgentAnomalyListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(response.anomalies.count, 2)

        let first = response.anomalies[0]
        XCTAssertEqual(first.kind, .unknown("FUTURE_NEW_DETECTOR"))
        XCTAssertEqual(first.severity, .unknown("catastrophic"))
        XCTAssertEqual(first.status, .unknown("escalated"))
        XCTAssertEqual(first.occurrenceCount, 4)
        XCTAssertEqual(first.navigableSessionId, "sess_123")

        let second = response.anomalies[1]
        XCTAssertEqual(second.kind, .cacheCollapse)
        XCTAssertEqual(second.severity, .critical)
        XCTAssertEqual(second.status, .open)
        XCTAssertEqual(second.occurrenceCount, 1)
        XCTAssertNil(second.navigableSessionId)

        // Summary computed automatically when omitted
        XCTAssertEqual(response.summary.total, 2)
        XCTAssertEqual(response.summary.open, 1)
        XCTAssertEqual(response.summary.openCriticalCount, 1)
    }

    func testPromptTemplateForwardCompatibleDecoding() throws {
        // Hub format (name, source, body, object variables) + alternate format (slug, scope, content, string variables, unknown enums)
        let json = """
        {
          "templates": [
            {
              "name": "code-review",
              "title": "Code Review",
              "description": "Review branch diffs",
              "category": "review",
              "source": "builtin",
              "body": "Review {{branch}} focusing on {{focus}}.",
              "variables": [
                { "name": "branch", "label": "Branch", "defaultValue": "main", "required": true }
              ]
            },
            {
              "slug": "future-tpl",
              "title": "Future Template",
              "category": "security_audit",
              "scope": "workspace",
              "content": "Audit {{target}}",
              "variables": ["target"]
            }
          ]
        }
        """
        let response = try JSONDecoder().decode(PromptTemplateListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(response.templates.count, 2)

        let t1 = response.templates[0]
        XCTAssertEqual(t1.slug, "code-review")
        XCTAssertEqual(t1.name, "code-review")
        XCTAssertEqual(t1.category, .review)
        XCTAssertEqual(t1.scope, .builtin)
        XCTAssertEqual(t1.variables.first?.defaultValue, "main")
        XCTAssertEqual(t1.variables.first?.required, true)

        let t2 = response.templates[1]
        XCTAssertEqual(t2.slug, "future-tpl")
        XCTAssertEqual(t2.category, .unknown("security_audit"))
        XCTAssertEqual(t2.scope, .unknown("workspace"))
        XCTAssertEqual(t2.body, "Audit {{target}}")
        XCTAssertEqual(t2.variables.map(\.name), ["target"])
    }

    func testMemoryCardForwardCompatibleDecoding() throws {
        let json = """
        {
          "cards": [
            {
              "scope": "bot",
              "scopeId": "architect",
              "scopeLabel": "Architect",
              "category": "pitfall",
              "key": "swift.concurrency-v6",
              "summary": "Avoid non-Sendable captures across actors",
              "updatedAt": "2026-12-28",
              "isStale": true,
              "hitCount": 7
            },
            {
              "scope": "team_shared",
              "category": "runbook",
              "key": "deploy.notes",
              "summary": "Unknown future scope and category",
              "tags": ["release", "ops"],
              "updatedAt": 1798400000000
            }
          ]
        }
        """
        let response = try JSONDecoder().decode(MemoryListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(response.cards.count, 2)

        let c1 = response.cards[0]
        XCTAssertEqual(c1.scope, .bot)
        XCTAssertEqual(c1.botId, "architect")
        XCTAssertEqual(c1.category, .pitfall)
        XCTAssertTrue(c1.isStale)
        XCTAssertEqual(c1.hitCount, 7)

        let c2 = response.cards[1]
        XCTAssertEqual(c2.scope, .unknown("team_shared"))
        XCTAssertEqual(c2.category, .unknown("runbook"))
        XCTAssertEqual(c2.tags, ["release", "ops"])
        XCTAssertNotNil(c2.updatedAt)

        XCTAssertTrue(MemoryCardSummary.isValidKey("db.primary-v2"))
        XCTAssertFalse(MemoryCardSummary.isValidKey("a"))
        XCTAssertFalse(MemoryCardSummary.isValidKey("../escape"))
        XCTAssertFalse(MemoryCardSummary.isValidKey("UPPER_CASE"))
    }

    // MARK: - 2. PromptTemplateInterpolator Unit Tests

    func testInterpolatorExtractionOrderingDeduplicationAndEdgeCases() {
        let template = """
        Inspect {{branch}} for {{ focus }} issues.
        Re-verify {{branch}} against {{base_ref}} and keep {single}, {{unclosed, }}, {{}}, {{bad space}}, {{123bad}} intact.
        """

        let placeholders = PromptTemplateInterpolator.extractPlaceholders(from: template)
        XCTAssertEqual(placeholders, ["branch", "focus", "base_ref"])

        let rendered = PromptTemplateInterpolator.render(
            template: template,
            values: ["branch": "feat/ios-ops", "focus": "concurrency"],
            defaults: ["base_ref": "origin/main"]
        )
        XCTAssertTrue(rendered.contains("Inspect feat/ios-ops for concurrency issues."))
        XCTAssertTrue(rendered.contains("Re-verify feat/ios-ops against origin/main"))
        XCTAssertTrue(rendered.contains("{single}, {{unclosed, }}, {{}}, {{bad space}}, {{123bad}} intact."))
    }

    func testInterpolatorAvoidsDuplicateSpacesAndHandlesEmptyValues() {
        let template = "Run {{mode}} tests on {{target}} now"

        // Removing an empty optional variable must not create double spaces
        let removedEmpty = PromptTemplateInterpolator.render(
            template: template,
            values: ["target": "NousCore"],
            defaults: ["mode": ""],
            keepUnfilledPlaceholders: false
        )
        XCTAssertEqual(removedEmpty, "Run tests on NousCore now")

        // Values with accidental outer spaces must not double-space surrounding text
        let paddedValue = PromptTemplateInterpolator.render(
            template: template,
            values: ["mode": " swift ", "target": " NousCore "]
        )
        XCTAssertEqual(paddedValue, "Run swift tests on NousCore now")

        // Empty template
        XCTAssertEqual(PromptTemplateInterpolator.extractPlaceholders(from: ""), [])
        XCTAssertEqual(PromptTemplateInterpolator.render(template: "", values: ["a": "b"]), "")

        // Draft insertion without duplicate spaces or leading blank lines
        XCTAssertEqual(
            PromptTemplateInterpolator.insertIntoDraft(existingDraft: "   ", renderedPrompt: "Review PR #27"),
            "Review PR #27"
        )
        XCTAssertEqual(
            PromptTemplateInterpolator.insertIntoDraft(existingDraft: "Context note", renderedPrompt: "Review PR #27"),
            "Context note\n\nReview PR #27"
        )
        XCTAssertEqual(
            PromptTemplateInterpolator.insertIntoDraft(existingDraft: "Context note\n", renderedPrompt: "Review PR #27"),
            "Context note\n\nReview PR #27"
        )
    }

    // MARK: - 3. SyncEngine Graceful 404 Degradation & Request Payload Verification

    func testSyncEngineGracefulHttp404Degradation() async throws {
        let (engine, transport) = makeTestEngine { _, _, _, _ in
            HubHttpResponse(status: 404, headers: [:], body: Data(#"{"error":"NOT_FOUND"}"#.utf8))
        }

        let obs = try await engine.fetchObservatoryOverview(range: .d7)
        XCTAssertNil(obs)

        let anomalies = try await engine.fetchAnomalies(status: "open", severity: .critical)
        XCTAssertTrue(anomalies.unsupportedByHub)
        XCTAssertTrue(anomalies.anomalies.isEmpty)

        let scan = try await engine.triggerAnomalyScan()
        XCTAssertNil(scan)

        let updatedAnomaly = try await engine.updateAnomalyStatus(id: "anom_1", status: .resolved, note: "fixed")
        XCTAssertNil(updatedAnomaly)

        let templates = try await engine.fetchPromptTemplates(botId: "bot_1", category: .review)
        XCTAssertTrue(templates.unsupportedByHub)
        XCTAssertTrue(templates.templates.isEmpty)

        let templateDetail = try await engine.fetchPromptTemplateDetail(slug: "code-review")
        XCTAssertNil(templateDetail)

        let memoryList = try await engine.fetchMemoryCards(scope: .global)
        XCTAssertTrue(memoryList.unsupportedByHub)
        XCTAssertTrue(memoryList.cards.isEmpty)

        let memoryDetail = try await engine.fetchMemoryCardDetail(scope: .global, category: .preference, key: "style")
        XCTAssertNil(memoryDetail)

        let upserted = try await engine.upsertMemoryCard(
            MemoryCardUpsertRequest(scope: .global, category: .preference, key: "style", summary: "Use Swift 6", content: "Details")
        )
        XCTAssertNil(upserted)

        let deleted = try await engine.deleteMemoryCard(scope: .global, category: .preference, key: "style")
        XCTAssertFalse(deleted)

        XCTAssertEqual(transport.requests.count, 10)
    }

    func testSyncEngineAnomalyStatusUpdateAndMemoryCrudPayloads() async throws {
        let (engine, transport) = makeTestEngine { _, method, path, _ in
            if method == "POST", path == "/api/v1/observatory/anomalies/anom_42/status" {
                let body = """
                {
                  "ok": true,
                  "anomaly": {
                    "id": "anom_42",
                    "kind": "TOOL_ERROR_LOOP",
                    "severity": "critical",
                    "status": "acknowledged",
                    "title": "Repeated shell failure",
                    "summary": "4 consecutive non-zero exits",
                    "occurrenceCount": 4
                  }
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            if method == "PUT", path == "/api/v1/knowledge/memory/card" {
                let body = """
                {
                  "card": {
                    "scope": "project",
                    "scopeId": "proj_nous",
                    "scopeLabel": "nous",
                    "category": "env",
                    "key": "ios.verify",
                    "summary": "Use oss-ios-verify.sh",
                    "content": "# iOS Verify\\nRun headless verify.",
                    "updatedAt": "2026-12-29",
                    "verifiedAt": "2026-12-29",
                    "isExpired": false,
                    "isStale": false,
                    "byteSize": 32,
                    "hitCount": 0
                  },
                  "commitOid": "abc1234"
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
            }
            if method == "DELETE", path.hasPrefix("/api/v1/knowledge/memory/card?") {
                return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"ok":true,"commitOid":"def5678"}"#.utf8))
            }
            return HubHttpResponse(status: 404, headers: [:], body: Data())
        }

        let updated = try await engine.updateAnomalyStatus(
            id: "anom_42",
            status: .acknowledged,
            note: "Investigating tool timeout"
        )
        XCTAssertEqual(updated?.id, "anom_42")
        XCTAssertEqual(updated?.status, .acknowledged)

        let saved = try await engine.upsertMemoryCard(
            MemoryCardUpsertRequest(
                scope: .project,
                projectId: "proj_nous",
                category: .env,
                key: "ios.verify",
                summary: "Use oss-ios-verify.sh",
                content: "# iOS Verify\nRun headless verify."
            )
        )
        XCTAssertEqual(saved?.key, "ios.verify")
        XCTAssertEqual(saved?.scope, .project)

        let deleted = try await engine.deleteMemoryCard(
            scope: .project,
            category: .env,
            key: "ios.verify",
            projectId: "proj_nous"
        )
        XCTAssertTrue(deleted)

        let reqs = transport.requests
        XCTAssertEqual(reqs.count, 3)

        // Verify anomaly status JSON body
        let statusBody = try XCTUnwrap(reqs[0].bodyText)
        let statusObj = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(statusBody.utf8)) as? [String: Any]
        )
        XCTAssertEqual(statusObj["status"] as? String, "acknowledged")
        XCTAssertEqual(statusObj["note"] as? String, "Investigating tool timeout")

        // Verify memory upsert JSON body
        let upsertBody = try XCTUnwrap(reqs[1].bodyText)
        let upsertObj = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(upsertBody.utf8)) as? [String: Any]
        )
        XCTAssertEqual(upsertObj["scope"] as? String, "project")
        XCTAssertEqual(upsertObj["projectId"] as? String, "proj_nous")
        XCTAssertEqual(upsertObj["category"] as? String, "env")
        XCTAssertEqual(upsertObj["key"] as? String, "ios.verify")

        // Verify delete query string
        XCTAssertTrue(reqs[2].path.contains("scope=project"))
        XCTAssertTrue(reqs[2].path.contains("category=env"))
        XCTAssertTrue(reqs[2].path.contains("key=ios.verify"))
        XCTAssertTrue(reqs[2].path.contains("projectId=proj_nous"))
    }

    func testSyncEngineRetriesReadOnTransientDisconnect() async throws {
        let (engine, transport) = makeTestEngine { callCount, _, _, _ in
            if callCount == 1 {
                throw HubTransportError.disconnected("transient socket reset")
            }
            let body = """
            {
              "generatedAt": 1798400000000,
              "tokens": { "totalInput": 5000, "totalCached": 4000, "totalOutput": 1000, "cacheHitRatio": 0.8 },
              "sessions": { "total": 2, "byStatus": { "running": 1 } },
              "jobs": { "total": 5, "byState": { "running": 1, "completed": 4 } }
            }
            """
            return HubHttpResponse(status: 200, headers: [:], body: Data(body.utf8))
        }

        let overview = try await engine.fetchObservatoryOverview(range: .h24)
        XCTAssertEqual(overview?.tokens.totalTokens, 6_000)
        XCTAssertEqual(overview?.tokens.cacheHitPercent, 80)
        XCTAssertEqual(transport.requests.count, 2)
    }
}
