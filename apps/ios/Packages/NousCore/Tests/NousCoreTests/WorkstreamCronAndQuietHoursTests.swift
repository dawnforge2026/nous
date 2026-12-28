import Foundation
import XCTest
@testable import NousCore

final class WorkstreamCronAndQuietHoursTests: XCTestCase {
    // MARK: - 1. WorkstreamDetail & WorkstreamDoc Decoding

    func testWorkstreamDetailAndDocDecoding() throws {
        let detailJson = """
        {
          "workstream": {
            "id": "ws_123",
            "title": "Mobile Cockpit Companion",
            "status": "active",
            "phase": "verifying",
            "coordinatorBotId": "bot_arch",
            "briefMd": "## Summary\\nShip mobile docs reader.",
            "closureSummary": null,
            "tags": ["ios", "docs"],
            "createdAt": 1700000000000,
            "updatedAt": 1700000500000
          },
          "docs": [
            {
              "id": "doc_1",
              "workstreamId": "ws_123",
              "slug": "prd",
              "title": "Product Requirements",
              "authorBotId": "bot_arch",
              "byteSize": 1024,
              "updatedAt": 1700000400000
            },
            {
              "id": "doc_2",
              "workstreamId": "ws_123",
              "slug": "design.md",
              "title": "Architecture Design",
              "byteSize": 2048,
              "updatedAt": 1700000450000
            }
          ],
          "sessions": [
            {
              "id": "sess_ws_1",
              "botId": "bot_arch",
              "nodeId": "node_mac",
              "rootSessionId": "sess_ws_1",
              "title": "Implement Workstream Reader",
              "workstreamId": "ws_123",
              "provider": "codex-acp",
              "model": "gpt-5.4",
              "generation": 1,
              "status": "running",
              "derivedState": "running",
              "turnCount": 2,
              "stepCount": 5,
              "totalInputTokens": 4000,
              "totalCachedTokens": 2000,
              "totalOutputTokens": 900,
              "archived": false,
              "pinned": true,
              "createdAt": 1700000100000,
              "updatedAt": 1700000490000
            }
          ],
          "worktrees": []
        }
        """

        let detail = try JSONDecoder().decode(WorkstreamDetail.self, from: Data(detailJson.utf8))
        XCTAssertEqual(detail.workstream.id, "ws_123")
        XCTAssertEqual(detail.workstream.phase, "verifying")
        XCTAssertEqual(detail.workstream.tags, ["ios", "docs"])
        XCTAssertEqual(detail.docs.count, 2)
        XCTAssertEqual(detail.docs[0].slug, "prd")
        XCTAssertEqual(detail.docs[0].filename, "prd.md")
        XCTAssertEqual(detail.docs[1].filename, "design.md")
        XCTAssertEqual(detail.sessions.count, 1)
        XCTAssertEqual(detail.sessions[0].id, "sess_ws_1")

        let docResponseJson = """
        {
          "doc": {
            "id": "doc_1",
            "workstreamId": "ws_123",
            "slug": "prd",
            "title": "Product Requirements",
            "authorBotId": "bot_arch",
            "byteSize": 42,
            "updatedAt": 1700000400000,
            "contentMd": "# PRD\\n\\n- [x] Mobile reader"
          }
        }
        """
        let docRes = try JSONDecoder().decode(WorkstreamDocResponse.self, from: Data(docResponseJson.utf8))
        XCTAssertEqual(docRes.doc.id, "doc_1")
        XCTAssertEqual(docRes.doc.filename, "prd.md")
        XCTAssertEqual(docRes.doc.contentMd, "# PRD\n\n- [x] Mobile reader")

        // Minimal workstream detail payload (omits optional docs/sessions)
        let minimalJson = """
        {
          "workstream": {
            "id": "ws_min",
            "title": "Minimal"
          }
        }
        """
        let minimal = try JSONDecoder().decode(WorkstreamDetail.self, from: Data(minimalJson.utf8))
        XCTAssertEqual(minimal.workstream.id, "ws_min")
        XCTAssertTrue(minimal.docs.isEmpty)
        XCTAssertTrue(minimal.sessions.isEmpty)
    }

    // MARK: - 2. Backward-Compatible DevicePushChannelConfig & Quiet Hours Decoding

    func testDevicePushChannelBackwardCompatibleDecodingWithAndWithoutQuietHours() throws {
        // Legacy Hub summary without quietHours key
        let legacySummaryJson = """
        {
          "deviceId": "dev_legacy",
          "provider": "bark",
          "endpointUrl": "https://bark.example.org",
          "hasDeviceKeyOrToken": true,
          "deviceKeyHint": "****ab12",
          "hasEncryptionKey": true,
          "events": ["turn_completed", "approval_req"],
          "deepLinkScheme": "nous",
          "enabled": true,
          "updatedAt": 1700000000000
        }
        """
        let legacySummary = try JSONDecoder().decode(DevicePushChannelSummary.self, from: Data(legacySummaryJson.utf8))
        XCTAssertEqual(legacySummary.deviceId, "dev_legacy")
        XCTAssertNil(legacySummary.quietHours)
        XCTAssertTrue(legacySummary.hasEncryptionKey)

        // Legacy config without quietHours key
        let legacyConfigJson = """
        {
          "provider": "bark",
          "endpointUrl": "https://bark.example.org",
          "events": ["turn_failed", "approval_req"],
          "deepLinkScheme": "nous",
          "enabled": true
        }
        """
        let legacyConfig = try JSONDecoder().decode(DevicePushChannelConfig.self, from: Data(legacyConfigJson.utf8))
        XCTAssertNil(legacyConfig.quietHours)
        XCTAssertEqual(legacyConfig.events, [.turnFailed, .approvalReq])

        // Encoding config with quietHours == nil omits the key for older Hubs
        let encodedLegacy = try JSONEncoder().encode(legacyConfig)
        let legacyObj = try XCTUnwrap(JSONSerialization.jsonObject(with: encodedLegacy) as? [String: Any])
        XCTAssertNil(legacyObj["quietHours"])

        // Modern payload WITH quietHours round-trips cleanly
        let qh = MobileQuietHours(
            enabled: true,
            startHour: 22,
            startMinute: 30,
            endHour: 7,
            endMinute: 15,
            timezone: "Asia/Shanghai",
            bypassHardL2: true
        )
        XCTAssertEqual(qh.formattedWindow, "22:30 – 07:15")

        let modernConfig = DevicePushChannelConfig(
            provider: .bark,
            endpointUrl: "https://bark.example.org",
            deviceKeyOrToken: "demo_key",
            encryptionKeyB64: nil,
            events: [.turnCompleted, .approvalReq],
            deepLinkScheme: "nous",
            enabled: true,
            quietHours: qh
        )
        let encodedModern = try JSONEncoder().encode(modernConfig)
        let decodedModern = try JSONDecoder().decode(DevicePushChannelConfig.self, from: encodedModern)
        XCTAssertEqual(decodedModern.quietHours, qh)

        let modernSummaryJson = """
        {
          "deviceId": "dev_modern",
          "provider": "bark",
          "endpointUrl": "https://bark.example.org",
          "hasDeviceKeyOrToken": true,
          "deviceKeyHint": "****cd34",
          "hasEncryptionKey": false,
          "events": ["approval_req"],
          "deepLinkScheme": "nous",
          "enabled": true,
          "updatedAt": 1700000100000,
          "quietHours": {
            "enabled": true,
            "startHour": 23,
            "startMinute": 0,
            "endHour": 8,
            "endMinute": 0,
            "timezone": "UTC",
            "bypassHardL2": false
          }
        }
        """
        let modernSummary = try JSONDecoder().decode(DevicePushChannelSummary.self, from: Data(modernSummaryJson.utf8))
        XCTAssertEqual(modernSummary.quietHours?.enabled, true)
        XCTAssertEqual(modernSummary.quietHours?.formattedWindow, "23:00 – 08:00")
        XCTAssertEqual(modernSummary.quietHours?.bypassHardL2, false)
        XCTAssertEqual(modernSummary.quietHours?.timezone, "UTC")
    }

    // MARK: - 3. Cron Creation & Update Payload Encoding

    func testCronCreationAndUpdatePayloadEncoding() throws {
        // One-shot wakeup payload
        let oneShot = CreateCronJobInput(
            name: "Check Staging Rollout",
            scheduleMode: "once",
            cronExpr: "",
            timezone: "UTC",
            runAt: 1_760_000_000_000,
            autoDelete: true,
            kind: "turn",
            botId: "bot_ops",
            prompt: "Verify staging health endpoints and report status.",
            enabled: true
        )
        let oneShotData = try JSONEncoder().encode(oneShot)
        let oneShotObj = try XCTUnwrap(JSONSerialization.jsonObject(with: oneShotData) as? [String: Any])
        XCTAssertEqual(oneShotObj["name"] as? String, "Check Staging Rollout")
        XCTAssertEqual(oneShotObj["scheduleMode"] as? String, "once")
        XCTAssertEqual(oneShotObj["runAt"] as? Int64, 1_760_000_000_000)
        XCTAssertEqual(oneShotObj["autoDelete"] as? Bool, true)
        XCTAssertEqual(oneShotObj["botId"] as? String, "bot_ops")
        XCTAssertEqual(oneShotObj["kind"] as? String, "turn")
        XCTAssertEqual(oneShotObj["enabled"] as? Bool, true)

        // Recurring cron payload
        let recurring = CreateCronJobInput(
            name: "Weekday Morning Standup",
            scheduleMode: "recurring",
            cronExpr: "30 9 * * 1-5",
            timezone: "America/Los_Angeles",
            runAt: nil,
            autoDelete: false,
            kind: "turn",
            botId: "bot_architect",
            prompt: "Summarize open PRs and CI status.",
            enabled: true
        )
        let recurringData = try JSONEncoder().encode(recurring)
        let recurringObj = try XCTUnwrap(JSONSerialization.jsonObject(with: recurringData) as? [String: Any])
        XCTAssertEqual(recurringObj["scheduleMode"] as? String, "recurring")
        XCTAssertEqual(recurringObj["cronExpr"] as? String, "30 9 * * 1-5")
        XCTAssertEqual(recurringObj["timezone"] as? String, "America/Los_Angeles")
        XCTAssertNil(recurringObj["runAt"])

        // Patch enable/disable payload
        let patch = UpdateCronJobInput(enabled: false)
        let patchData = try JSONEncoder().encode(patch)
        let patchObj = try XCTUnwrap(JSONSerialization.jsonObject(with: patchData) as? [String: Any])
        XCTAssertEqual(patchObj["enabled"] as? Bool, false)
        XCTAssertEqual(patchObj.keys.count, 1)
    }

    // MARK: - 4. Store Showcase Flows (Workstreams, Cron CRUD, Device Revoke)

    @MainActor
    func testMultiHubStoreWorkstreamCronAndRevokeShowcaseFlows() async throws {
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: UserDefaults(suiteName: "nous.test.wscron.\(UUID().uuidString)")!
        )
        let ws = WorkstreamSummary(
            id: "ws_test",
            title: "Test Workstream",
            phase: "in_progress",
            briefMd: "## Brief",
            docCount: 1
        )
        let doc = WorkstreamDoc(
            id: "doc_prd",
            workstreamId: "ws_test",
            slug: "prd",
            title: "PRD",
            contentMd: "# Requirements"
        )
        let detail = WorkstreamDetail(
            workstream: ws,
            docs: [WorkstreamDocSummary(id: doc.id, workstreamId: doc.workstreamId, slug: doc.slug, title: doc.title, byteSize: doc.byteSize, updatedAt: 100)],
            sessions: []
        )
        let otherDevice = ClientDeviceRecord(
            deviceId: "dev_other",
            label: "Other iPad",
            platform: "ios",
            fingerprint: String(repeating: "f", count: 64),
            status: "active",
            pairedAt: 100
        )

        store.loadShowcaseState(
            hubs: [],
            activeHubId: nil,
            connectionStatus: ConnectionStatus(badge: .directLan),
            snapshot: CachedHubSnapshot(workstreams: [ws]),
            eventsBySessionId: [:],
            cronJobs: [],
            pairedDevices: [otherDevice],
            workstreamDetailsById: ["ws_test": detail],
            workstreamDocsByKey: ["ws_test:prd": doc]
        )

        let fetchedDetail = try await store.fetchWorkstreamDetail(workstreamId: "ws_test")
        XCTAssertEqual(fetchedDetail.docs.count, 1)
        let fetchedDoc = try await store.fetchWorkstreamDoc(workstreamId: "ws_test", slug: "prd")
        XCTAssertEqual(fetchedDoc.contentMd, "# Requirements")

        let createdJob = try await store.createCronJob(
            CreateCronJobInput(
                name: "Nightly Audit",
                scheduleMode: "recurring",
                cronExpr: "0 9 * * *",
                botId: "bot_1",
                prompt: "Audit logs"
            )
        )
        XCTAssertEqual(store.cronJobs.count, 1)
        XCTAssertTrue(createdJob.enabled)

        await store.toggleCronJobEnabled(createdJob)
        XCTAssertEqual(store.cronJobs.first?.enabled, false)

        await store.deleteCronJob(createdJob)
        XCTAssertTrue(store.cronJobs.isEmpty)

        await store.revokeDevice(otherDevice)
        XCTAssertEqual(store.pairedDevices.first?.status, "revoked")
        XCTAssertNotNil(store.pairedDevices.first?.revokedAt)
    }
}
