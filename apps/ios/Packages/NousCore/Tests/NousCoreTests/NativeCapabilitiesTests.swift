import XCTest
@testable import NousCore

final class NativeCapabilitiesTests: XCTestCase {
    func testDecodeNativeCapabilitiesSnapshotAndFilterSlashCommands() throws {
        let json = """
        {
          "provider": "claude-acp",
          "source": "fallback",
          "availableCommands": [
            {
              "name": "plan",
              "description": "Toggle Plan mode",
              "tier": "workflow",
              "action": "mode_toggle",
              "semanticTags": ["plan"],
              "targetModeId": "plan"
            },
            {
              "name": "compact",
              "description": "Compact conversation context in-place",
              "tier": "workflow",
              "action": "immediate",
              "semanticTags": ["compact"]
            },
            {
              "name": "code-review",
              "description": "Review branch changes",
              "inputHint": "<branch or PR>",
              "tier": "workflow",
              "action": "prompt_prefix",
              "semanticTags": ["review"]
            },
            {
              "name": "status",
              "description": "Show account usage and limits",
              "tier": "info",
              "action": "immediate",
              "semanticTags": ["quota"]
            },
            {
              "name": "my-custom-skill",
              "description": "Run custom workflow (user)",
              "tier": "skill",
              "action": "prompt_prefix",
              "semanticTags": ["skill"]
            },
            {
              "name": "logout",
              "description": "Sign out of CLI",
              "tier": "blocked",
              "action": "blocked",
              "semanticTags": ["blocked"]
            }
          ],
          "availableModes": [
            { "id": "default", "name": "Default", "semantic": "default", "requiresWritePermission": false },
            { "id": "plan", "name": "Plan", "description": "Read-only architecture mode", "semantic": "plan", "requiresWritePermission": false },
            { "id": "acceptEdits", "name": "Accept Edits", "semantic": "accept_edits", "requiresWritePermission": true }
          ],
          "currentModeId": "default",
          "extraConfigOptions": [
            {
              "id": "fast",
              "name": "Fast mode",
              "type": "select",
              "currentValue": "on",
              "options": [
                { "value": "off", "name": "Off" },
                { "value": "on", "name": "On" }
              ]
            }
          ],
          "supportsCompact": true,
          "goalState": {
            "objective": "Ship PR 2 cleanly",
            "status": "running",
            "tokensUsed": 24000,
            "tokenBudget": 100000
          },
          "updatedAt": 1798350000000
        }
        """

        let snapshot = try JSONDecoder().decode(
            ProviderNativeCapabilitiesSnapshot.self,
            from: Data(json.utf8)
        )

        XCTAssertEqual(snapshot.provider, "claude-acp")
        XCTAssertEqual(snapshot.source, "fallback")
        XCTAssertTrue(snapshot.isFallbackSource)
        XCTAssertTrue(snapshot.hasPlanMode)
        XCTAssertTrue(snapshot.customWorkflowModes.isEmpty)
        XCTAssertTrue(ProviderModeSemantic.default.isPermissionShadowed)
        XCTAssertTrue(ProviderModeSemantic.acceptEdits.isPermissionShadowed)
        XCTAssertTrue(ProviderModeSemantic.auto.isPermissionShadowed)
        XCTAssertTrue(ProviderModeSemantic.bypass.isPermissionShadowed)
        XCTAssertFalse(ProviderModeSemantic.plan.isPermissionShadowed)
        XCTAssertFalse(ProviderModeSemantic.custom.isPermissionShadowed)
        XCTAssertEqual(snapshot.providerShortBadge, "Claude")
        XCTAssertTrue(snapshot.supportsCompact)
        XCTAssertFalse(snapshot.isPlanMode)
        XCTAssertEqual(snapshot.togglePlanTargetModeId, "plan")
        XCTAssertTrue(snapshot.hasActiveExtraConfigOption)
        XCTAssertTrue(snapshot.goalState?.isActiveOrPaused == true)

        // Live upgrade cleanly replaces fallback baseline source
        let liveIncoming = ProviderNativeCapabilitiesSnapshot(
            provider: "claude-acp",
            source: "live",
            availableCommands: [
                ProviderSlashCommand(name: "plan", description: "Live Plan", tier: .workflow, action: .modeToggle, semanticTags: ["plan"], targetModeId: "plan")
            ],
            availableModes: [
                ProviderMode(id: "default", name: "Default", semantic: .default, requiresWritePermission: false),
                ProviderMode(id: "plan", name: "Plan", semantic: .plan, requiresWritePermission: false),
                ProviderMode(id: "architect", name: "Architect", semantic: .custom, requiresWritePermission: false)
            ],
            currentModeId: "default",
            extraConfigOptions: [],
            supportsCompact: false,
            updatedAt: 1798350001000
        )
        let upgraded = snapshot.merged(with: liveIncoming)
        XCTAssertEqual(upgraded.source, "live")
        XCTAssertFalse(upgraded.isFallbackSource)
        XCTAssertEqual(upgraded.availableCommands.map(\.name), ["plan"])
        XCTAssertEqual(upgraded.customWorkflowModes.map(\.id), ["architect"])

        // Empty query hides Tier 3 skills and Tier 4 blocked commands
        let emptyResult = snapshot.filteredCommands(query: "")
        XCTAssertEqual(emptyResult.primary.map(\.name), ["plan", "compact", "code-review", "status"])
        XCTAssertTrue(emptyResult.skills.isEmpty)

        // Semantic tag search: "review" finds "code-review", "quota" finds "status"
        let reviewResult = snapshot.filteredCommands(query: "review")
        XCTAssertEqual(reviewResult.primary.map(\.name), ["code-review"])

        let quotaResult = snapshot.filteredCommands(query: "quota")
        XCTAssertEqual(quotaResult.primary.map(\.name), ["status"])

        // Non-empty query surfaces matching Tier 3 skill; blocked still excluded
        let skillResult = snapshot.filteredCommands(query: "custom")
        XCTAssertEqual(skillResult.skills.map(\.name), ["my-custom-skill"])

        let blockedResult = snapshot.filteredCommands(query: "logout")
        XCTAssertTrue(blockedResult.primary.isEmpty)
        XCTAssertTrue(blockedResult.skills.isEmpty)

        // Toggling Plan -> Default works cleanly
        var planSnap = snapshot
        planSnap.currentModeId = "plan"
        XCTAssertTrue(planSnap.isPlanMode)
        XCTAssertEqual(planSnap.togglePlanTargetModeId, "default")
    }

    func testSessionSummaryDecodesOptionalModeAndExtraConfigOptions() throws {
        let json = """
        {
          "id": "sess_native_1",
          "botId": "bot_1",
          "nodeId": "node_1",
          "rootSessionId": "sess_native_1",
          "provider": "claude-acp",
          "model": "claude-sonnet-4-6",
          "effort": "max",
          "currentModeId": "plan",
          "extraConfigOptions": { "fast": "on" },
          "generation": 1,
          "status": "idle",
          "turnCount": 2,
          "stepCount": 4,
          "totalInputTokens": 1000,
          "totalCachedTokens": 500,
          "totalOutputTokens": 200,
          "archived": false,
          "pinned": false,
          "createdAt": 1798350000000,
          "updatedAt": 1798350001000
        }
        """

        let session = try JSONDecoder().decode(SessionSummary.self, from: Data(json.utf8))
        XCTAssertEqual(session.effort, "max")
        XCTAssertEqual(session.currentModeId, "plan")
        XCTAssertEqual(session.extraConfigOptions?["fast"], "on")
    }

    @MainActor
    func testMultiHubStoreMergesNativeMetaAndCompactionUpdatesLive() {
        let store = MultiHubStore()
        let session = SessionSummary(
            id: "sess_live_1",
            botId: "bot_1",
            nodeId: "node_mac",
            provider: "antigravity",
            model: "gemini-3-pro",
            effort: "high",
            lastTurnContextTokens: 120_000,
            peakContextTokens: 120_000
        )

        let snap = ProviderNativeCapabilitiesSnapshot(
            provider: "antigravity",
            availableCommands: [
                ProviderSlashCommand(name: "goal", description: "Autonomous goal", tier: .workflow, action: .promptPrefix, semanticTags: ["goal"]),
                ProviderSlashCommand(name: "compact", description: "Compact", tier: .workflow, action: .immediate, semanticTags: ["compact"]),
            ],
            availableModes: [
                ProviderMode(id: "default", name: "Default", semantic: .default, requiresWritePermission: false),
                ProviderMode(id: "plan", name: "Plan", semantic: .plan, requiresWritePermission: false),
            ],
            currentModeId: "plan",
            supportsCompact: true,
            updatedAt: 100
        )

        // Provider-scoped live broadcast (before sessionId is attached)
        store.syncEngineDidReceiveNativeMeta(
            SessionNativeMetaUpdate(
                nodeId: "node_mac",
                sessionId: nil,
                provider: "antigravity",
                snapshot: snap
            )
        )

        let resolved = store.nativeCapabilities(for: session)
        XCTAssertNotNil(resolved)
        XCTAssertEqual(resolved?.providerShortBadge, "AGY")
        XCTAssertTrue(resolved?.isPlanMode == true)
        XCTAssertTrue(resolved?.supportsCompact == true)

        // Compaction start & complete events track compactingSessionIds cleanly
        let startEvt = SessionEvent(
            seq: 10,
            sessionId: "sess_live_1",
            turnIndex: 2,
            generation: 1,
            kind: "acp_extension",
            payload: .object(["kind": .string("compaction_update"), "status": .string("in_progress")]),
            createdAt: 200
        )
        store.syncEngineDidReceiveDurableEvent(startEvt)
        XCTAssertTrue(store.compactingSessionIds.contains("sess_live_1"))

        let doneEvt = SessionEvent(
            seq: 11,
            sessionId: "sess_live_1",
            turnIndex: 2,
            generation: 1,
            kind: "acp_extension",
            payload: .object([
                "kind": .string("compaction_update"),
                "status": .string("completed"),
                "tokensAfter": .number(32000),
            ]),
            createdAt: 300
        )
        store.syncEngineDidReceiveDurableEvent(doneEvt)
        XCTAssertFalse(store.compactingSessionIds.contains("sess_live_1"))
    }
}
