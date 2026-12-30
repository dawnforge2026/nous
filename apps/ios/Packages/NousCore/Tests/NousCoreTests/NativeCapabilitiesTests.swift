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

    func testDecodesAvailableModelsEffortsPiBadgeAndResolvesEffortSupport() throws {
        let snapJson = """
        {
          "provider": "pi-acp",
          "source": "live",
          "availableCommands": [],
          "availableModes": [],
          "extraConfigOptions": [],
          "availableModels": [
            {
              "id": "ollama/qwen2.5:32b",
              "label": "Qwen 2.5 32B",
              "contextWindowTokens": 131072,
              "supportedEfforts": ["off", "minimal", "low", "medium", "high"],
              "supportsEffort": true
            },
            {
              "id": "ollama/no-think:7b",
              "label": "No-Think 7B",
              "supportedEfforts": [],
              "supportsEffort": false
            }
          ],
          "availableEfforts": ["off", "minimal", "low", "medium", "high"],
          "supportsEffort": true,
          "supportsCompact": true,
          "updatedAt": 1798350005000
        }
        """

        let piSnap = try JSONDecoder().decode(
            ProviderNativeCapabilitiesSnapshot.self,
            from: Data(snapJson.utf8)
        )
        XCTAssertEqual(piSnap.providerShortBadge, "Pi")
        XCTAssertEqual(ProviderNativeCapabilitiesSnapshot(provider: "pi").providerShortBadge, "Pi")
        XCTAssertEqual(ProviderNativeCapabilitiesSnapshot(provider: "nous-pi-acp").providerShortBadge, "Pi")
        XCTAssertEqual(piSnap.availableModels?.count, 2)
        XCTAssertEqual(piSnap.availableEfforts, ["off", "minimal", "low", "medium", "high"])
        XCTAssertEqual(piSnap.supportsEffort, true)

        let qwenEffort = ProviderNativeCapabilitiesSnapshot.resolveEffortSupport(
            providerId: "pi-acp",
            modelId: "ollama/qwen2.5:32b",
            nativeCapabilities: piSnap
        )
        XCTAssertTrue(qwenEffort.supportsEffort)
        XCTAssertEqual(qwenEffort.supportedEfforts, ["off", "minimal", "low", "medium", "high"])

        let noThinkEffort = ProviderNativeCapabilitiesSnapshot.resolveEffortSupport(
            providerId: "pi-acp",
            modelId: "ollama/no-think:7b",
            nativeCapabilities: piSnap
        )
        XCTAssertFalse(noThinkEffort.supportsEffort)
        XCTAssertTrue(noThinkEffort.supportedEfforts.isEmpty)

        // Catalog entry decoding for `supportedEfforts`, `supportsEffort`, `availableEfforts`
        let catalogJson = """
        {
          "providers": [
            {
              "id": "claude-acp",
              "label": "Claude Code",
              "defaultModel": "claude-opus-4-6",
              "availableOnNodes": ["node-1"],
              "availableEfforts": ["low", "medium", "high", "max"],
              "supportsEffort": true,
              "models": [
                {
                  "id": "claude-opus-4-6",
                  "label": "Claude Opus 4.6",
                  "supportedEfforts": ["low", "medium", "high", "max"],
                  "supportsEffort": true
                },
                {
                  "id": "claude-haiku-4-5",
                  "label": "Claude Haiku 4.5",
                  "supportedEfforts": [],
                  "supportsEffort": false
                }
              ]
            }
          ]
        }
        """
        let catalog = try JSONDecoder().decode(ProviderModelsResponse.self, from: Data(catalogJson.utf8))
        XCTAssertEqual(catalog.providers.first?.availableEfforts, ["low", "medium", "high", "max"])
        XCTAssertEqual(catalog.providers.first?.supportsEffort, true)

        let opusSupport = ProviderNativeCapabilitiesSnapshot.resolveEffortSupport(
            providerId: "claude-code-acp",
            modelId: "claude-opus-4-6",
            providerCatalog: catalog.providers
        )
        XCTAssertTrue(opusSupport.supportsEffort)
        XCTAssertEqual(opusSupport.supportedEfforts, ["low", "medium", "high", "max"])

        let haikuSupport = ProviderNativeCapabilitiesSnapshot.resolveEffortSupport(
            providerId: "claude-acp",
            modelId: "claude-haiku-4-5",
            providerCatalog: catalog.providers
        )
        XCTAssertFalse(haikuSupport.supportsEffort)
        XCTAssertTrue(haikuSupport.supportedEfforts.isEmpty)
    }

    @MainActor
    func testMultiHubStoreInvalidatesStaleCapabilitiesOnCrossProviderSwitchAndNormalizesClaudeAlias() async {
        // Provider cache key normalizes claude-code-acp -> claude-acp
        XCTAssertEqual(
            MultiHubStore.nativeProviderCacheKey(nodeId: "node_1", provider: "claude-code-acp"),
            MultiHubStore.nativeProviderCacheKey(nodeId: "node_1", provider: "claude-acp")
        )

        let store = MultiHubStore()
        var session = SessionSummary(
            id: "sess_switch_1",
            botId: "bot_1",
            nodeId: "node_1",
            provider: "claude-acp",
            model: "claude-opus-4-6",
            effort: "max"
        )

        let claudeSnap = ProviderNativeCapabilitiesSnapshot(
            provider: "claude-acp",
            availableCommands: [
                ProviderSlashCommand(name: "claude-only", description: "Claude command", tier: .workflow, action: .promptPrefix)
            ],
            availableModes: [
                ProviderMode(id: "plan", name: "Plan", semantic: .plan, requiresWritePermission: false)
            ],
            currentModeId: "plan",
            supportsCompact: true,
            updatedAt: 100
        )
        let piSnap = ProviderNativeCapabilitiesSnapshot(
            provider: "pi-acp",
            availableCommands: [
                ProviderSlashCommand(name: "compact", description: "Pi compact", tier: .workflow, action: .immediate, semanticTags: ["compact"])
            ],
            availableModes: [],
            supportsCompact: true,
            updatedAt: 200
        )

        store.syncEngineDidReceiveNativeMeta(
            SessionNativeMetaUpdate(nodeId: "node_1", sessionId: session.id, provider: "claude-code-acp", snapshot: claudeSnap)
        )
        store.syncEngineDidReceiveNativeMeta(
            SessionNativeMetaUpdate(nodeId: "node_1", sessionId: nil, provider: "pi-acp", snapshot: piSnap)
        )

        // Before switch, Claude session gets Claude capabilities via normalized key
        XCTAssertEqual(store.nativeCapabilities(for: session)?.availableCommands.map(\.name), ["claude-only"])

        // When session switches provider to pi-acp, stale claude-acp session snapshot MUST NOT leak into nativeCapabilities(for:)
        session.provider = "pi-acp"
        session.model = "ollama/qwen2.5:32b"
        let switchedCaps = store.nativeCapabilities(for: session)
        XCTAssertEqual(switchedCaps?.provider, "pi-acp")
        XCTAssertEqual(switchedCaps?.availableCommands.map(\.name), ["compact"])
        XCTAssertFalse(switchedCaps?.availableCommands.contains(where: { $0.name == "claude-only" }) == true)
    }

    func testResolveDirectTypedSlashCommandsAndBlockedTier4bInterception() {
        let caps = ProviderNativeCapabilitiesSnapshot(
            provider: "claude-acp",
            availableCommands: [
                ProviderSlashCommand(name: "plan", description: "Plan mode", tier: .workflow, action: .modeToggle, semanticTags: ["plan"], targetModeId: "plan"),
                ProviderSlashCommand(name: "compact", description: "Compact", tier: .workflow, action: .immediate, semanticTags: ["compact"]),
                ProviderSlashCommand(name: "status", description: "Status", tier: .info, action: .immediate, semanticTags: ["quota"]),
                ProviderSlashCommand(name: "logout", description: "Sign out of CLI", tier: .blocked, action: .blocked, semanticTags: ["blocked"]),
            ],
            availableModes: [
                ProviderMode(id: "default", name: "Default", semantic: .default, requiresWritePermission: false),
                ProviderMode(id: "plan", name: "Plan", semantic: .plan, requiresWritePermission: false),
            ],
            supportsCompact: true,
            updatedAt: 100
        )

        XCTAssertEqual(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand(" /compact ", capabilities: caps),
            .compact
        )
        XCTAssertEqual(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("/PLAN", capabilities: caps),
            .togglePlan(targetModeId: "plan")
        )
        XCTAssertEqual(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("/clear", capabilities: caps),
            .newSession
        )
        XCTAssertEqual(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("/model", capabilities: caps),
            .openModelMenu
        )
        XCTAssertEqual(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("/effort", capabilities: caps),
            .openModelMenu
        )
        XCTAssertEqual(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("/rename", capabilities: caps),
            .openRename
        )
        XCTAssertEqual(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("/status", capabilities: caps),
            .sendImmediate(command: "/status")
        )
        XCTAssertEqual(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("/logout", capabilities: caps),
            .blocked(command: "/logout", description: "Sign out of CLI")
        )
        XCTAssertEqual(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("/logout --all", capabilities: caps),
            .blocked(command: "/logout", description: "Sign out of CLI")
        )
        // Multi-token non-blocked prompts and regular messages must NOT be intercepted
        XCTAssertNil(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("/plan refactor auth", capabilities: caps)
        )
        XCTAssertNil(
            ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand("hello world", capabilities: caps)
        )
    }
}
