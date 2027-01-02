#if DEBUG
import Foundation
import NousCore
import SwiftUI

enum ShowcaseRoute: String {
    case onboarding
    case needsYou
    case needsYouDecision
    case sessions
    case conversation
    case conversationTop
    case conversationLong
    case conversationError
    case mermaidShowcase
    case visualsShowcase
    case sessionInspector
    case filePreview
    case filePreviewCode
    case offline
    case fleet
    case workstreamDetail
    case settings
    case quickForwardSettings
    case shareHandoff
    case pairing
    case voice
    case raceArena
    case hubMaintenance
    case hubSwitchStress
}

struct DebugLaunchConfig {
    let isShowcaseEnabled: Bool
    let route: ShowcaseRoute
    let forcedTheme: ColorScheme?
    let enableClipboardCatchInShowcase: Bool

    var modalRoute: String? {
        switch route {
        case .settings, .quickForwardSettings, .shareHandoff, .pairing, .voice, .sessionInspector, .filePreview, .filePreviewCode, .raceArena: return route.rawValue
        default: return nil
        }
    }

    var startConversationAtTop: Bool {
        route == .conversationTop || route == .mermaidShowcase || route == .visualsShowcase
    }

    static func parse(arguments: [String] = ProcessInfo.processInfo.arguments) -> DebugLaunchConfig {
        let enabled = arguments.contains("-nous-showcase")

        var route: ShowcaseRoute = .needsYou
        if let idx = arguments.firstIndex(of: "-nous-route"), idx + 1 < arguments.count {
            let raw = arguments[idx + 1]
            route = ShowcaseRoute(rawValue: raw) ?? .needsYou
        }

        var theme: ColorScheme? = nil
        if let idx = arguments.firstIndex(of: "-nous-theme"), idx + 1 < arguments.count {
            switch arguments[idx + 1].lowercased() {
            case "light": theme = .light
            case "dark": theme = .dark
            default: theme = nil
            }
        }

        let enableClipboardCatchInShowcase = arguments.contains("-nous-enable-clipboard-catch")

        return DebugLaunchConfig(
            isShowcaseEnabled: enabled,
            route: route,
            forcedTheme: theme,
            enableClipboardCatchInShowcase: enableClipboardCatchInShowcase
        )
    }
}

/// Deterministic, realistic, 100% generic showcase fixtures for `#if DEBUG -nous-showcase`
/// Simulator visual inspection and E2E verification across every screen and theme.
@MainActor
enum DemoShowcaseFixtures {
    static func hydrate(store: MultiHubStore, route: ShowcaseRoute) {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        if route == .onboarding {
            store.loadShowcaseState(
                hubs: [],
                activeHubId: nil,
                connectionStatus: ConnectionStatus(badge: .offline),
                snapshot: CachedHubSnapshot(),
                eventsBySessionId: [:],
                selectedTab: .needsYou,
                selectedSessionId: nil
            )
            return
        }

        let hubHome = HubProfile(
            id: "hub_studio_main",
            name: route == .settings ? "Studio Engineering Production Hub" : "Studio Hub",
            profileName: "home",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://192.168.1.42:8788"],
            relay: PairingQrRelayInfo(
                url: "wss://relay.example.org/ws",
                roomId: String(repeating: "a", count: 64),
                hubFingerprint: String(repeating: "a", count: 64),
                hubPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n-----END PUBLIC KEY-----\n"
            ),
            deviceId: "dev_ios_studio_01",
            deviceFingerprint: String(repeating: "c", count: 64),
            hubFingerprint: String(repeating: "a", count: 64),
            storagePolicy: .ephemeralEncrypted,
            cacheTtlDays: 7,
            pairedAt: nowMs - 86_400_000 * 3
        )

        let hubWork = HubProfile(
            id: "hub_lab_intranet",
            name: "Lab Intranet",
            profileName: "work",
            networkBoundary: .intranetOnly,
            directUrls: ["http://10.24.8.15:8787"],
            relay: nil,
            deviceId: "dev_ios_lab_02",
            deviceFingerprint: String(repeating: "d", count: 64),
            hubFingerprint: String(repeating: "b", count: 64),
            storagePolicy: .memoryOnly,
            cacheTtlDays: 1,
            pairedAt: nowMs - 86_400_000 * 10
        )

        let bots: [BotSummary] = [
            BotSummary(
                id: "bot_architect",
                name: "Architect",
                slug: "architect",
                description: "Full-stack systems engineer for Rust, TypeScript & Swift architecture.",
                defaultProjectId: "proj_nous",
                defaultNodeId: "node_mac_studio",
                defaultProvider: "codex-acp",
                defaultModel: "gpt-5.4",
                defaultEffort: "high"
            ),
            BotSummary(
                id: "bot_qa",
                name: "Verifier",
                slug: "verifier",
                description: "Autonomous black-box E2E verifier & regression sentinel.",
                defaultProjectId: "proj_nous",
                defaultNodeId: "node_linux_ci",
                defaultProvider: "claude-acp",
                defaultModel: "claude-sonnet-4-5",
                defaultEffort: "medium"
            ),
            BotSummary(
                id: "bot_ops",
                name: "Ops Pilot",
                slug: "ops",
                description: "Cluster diagnostics, release packaging & cross-OS builds.",
                defaultProjectId: "proj_relay",
                defaultNodeId: "node_win_gpu",
                defaultProvider: "gemini-acp",
                defaultModel: "gemini-2.5-pro",
                defaultEffort: "high"
            ),
            BotSummary(
                id: "bot_research",
                name: "Researcher",
                slug: "research",
                description: "Fast codebase synthesis, benchmarking & RFC drafting.",
                defaultProjectId: "proj_nous",
                defaultNodeId: "node_mac_studio",
                defaultProvider: "claude-acp",
                defaultModel: "claude-haiku-4-5",
                defaultEffort: "low"
            ),
        ]

        let nodes: [NodeSummary] = [
            NodeSummary(
                id: "node_mac_studio",
                name: "Mac Studio M4",
                platform: "darwin",
                arch: "arm64",
                status: "online",
                capabilities: NodeCapabilities(
                    acpProviders: ["codex-acp", "claude-acp", "gemini-acp"],
                    herdrCore: true,
                    agentBrowser: true,
                    desktopCua: DesktopCuaCapabilities(available: true, backend: "macos-accessibility"),
                    osSandbox: "seatbelt",
                    cow: "apfs"
                ),
                lastHeartbeat: nowMs - 8_000,
                cpuLoadPct: 24,
                memoryUsedMb: 11_420,
                agentVersion: "0.9.2"
            ),
            NodeSummary(
                id: "node_linux_ci",
                name: "Linux Build Box",
                platform: "linux",
                arch: "x64",
                status: "online",
                capabilities: NodeCapabilities(
                    acpProviders: ["codex-acp", "claude-acp"],
                    herdrCore: true,
                    agentBrowser: true,
                    desktopCua: DesktopCuaCapabilities(available: false),
                    osSandbox: "bwrap",
                    cow: "reflink"
                ),
                lastHeartbeat: nowMs - 14_000,
                cpuLoadPct: 52,
                memoryUsedMb: 6_840,
                agentVersion: "0.9.2"
            ),
            NodeSummary(
                id: "node_win_gpu",
                name: "Win11 Workstation",
                platform: "win32",
                arch: "x64",
                status: "offline",
                capabilities: NodeCapabilities(
                    acpProviders: ["codex-acp"],
                    herdrCore: true,
                    agentBrowser: false,
                    desktopCua: DesktopCuaCapabilities(available: true, backend: "uiautomation"),
                    osSandbox: "none",
                    cow: "none"
                ),
                lastHeartbeat: nowMs - 42 * 60_000,
                cpuLoadPct: nil,
                memoryUsedMb: nil,
                agentVersion: "0.9.1"
            ),
        ]

        let projects: [ProjectSummary] = [
            ProjectSummary(id: "proj_nous", name: "nous", nodeId: "node_mac_studio", repoPath: "/workspace/nous", defaultBranch: "main", defaultBotId: "bot_architect", nodeName: "Mac Studio M4", nodeOnline: true, activeSessionCount: 3),
            ProjectSummary(id: "proj_relay", name: "cloud-relay", nodeId: "node_linux_ci", repoPath: "/workspace/cloud-relay", defaultBranch: "main", defaultBotId: "bot_ops", nodeName: "Linux Build Box", nodeOnline: true, activeSessionCount: 1),
        ]

        let workstreams: [WorkstreamSummary] = [
            WorkstreamSummary(
                id: "ws_ios_v2",
                title: "iOS Calm Precision Overhaul",
                status: "active",
                phase: "verifying",
                coordinatorBotId: "bot_architect",
                briefMd: "Upgrade iOS companion to Calm Precision v2 adaptive surfaces, block-level Markdown tables, and rock-solid E2EE relay transport.",
                tags: ["ios", "ux", "e2ee"],
                activeSessionCount: 2,
                totalSessionCount: 4,
                activeWorktreeCount: 1,
                docCount: 3,
                createdAt: nowMs - 86_400_000 * 2,
                updatedAt: nowMs - 180_000
            ),
            WorkstreamSummary(
                id: "ws_relay_hardening",
                title: "Relay Frame Ordering & Hot-Switch",
                status: "active",
                phase: "in_progress",
                coordinatorBotId: "bot_ops",
                briefMd: "Eliminate concurrent outbound E2EE sequence races and migrate /ws/ui seamlessly when LAN becomes reachable.",
                tags: ["relay", "reliability"],
                activeSessionCount: 1,
                totalSessionCount: 2,
                activeWorktreeCount: 1,
                docCount: 2,
                createdAt: nowMs - 86_400_000 * 4,
                updatedAt: nowMs - 1_400_000
            ),
        ]

        let showcasePlan = SessionPlanSnapshot(
            planId: "plan_ios_v2",
            entries: [
                PlanEntry(content: "Audit NousCore transport & sync reliability invariants", status: "completed"),
                PlanEntry(content: "Serialize RelayTransport FIFO outbound E2EE queue", status: "completed"),
                PlanEntry(content: "Implement block-level Markdown tables & syntax highlighting", status: "in_progress", activeForm: "Verifying Markdown table & code rendering"),
                PlanEntry(content: "Run SwiftPM unit suite & headless iOS Simulator E2E", status: "pending"),
                PlanEntry(content: "Capture Light & Dark visual snapshots for QA review", status: "pending"),
            ],
            turnIndex: 3,
            updatedAt: nowMs - 25_000
        )

        let showcaseSessionId = "sess_showcase_main"
        let sessions: [SessionSummary] = [
            SessionSummary(
                id: showcaseSessionId,
                botId: "bot_architect",
                nodeId: "node_mac_studio",
                title: "Calm Precision iOS Overhaul & E2EE Fixes",
                projectId: "proj_nous",
                workstreamId: "ws_ios_v2",
                worktreePath: "/workspace/nous/.worktrees/feat-ios-calm-precision",
                branchName: "feat/ios-calm-precision",
                provider: "codex-acp",
                model: "gpt-5.4",
                effort: "high",
                contextWindowTokens: 200_000,
                lastTurnInputTokens: 64_200,
                lastTurnContextTokens: 64_200,
                peakContextTokens: 78_500,
                status: route == .conversationError ? "idle" : "running",
                derivedState: route == .conversationError ? .error : .running,
                pendingAttentionCount: 1,
                turnCount: 4,
                stepCount: 11,
                totalInputTokens: 124_000,
                totalCachedTokens: 98_000,
                totalOutputTokens: 21_400,
                latestPlan: showcasePlan,
                archived: false,
                pinned: true,
                firstUserPreview: "Audit RelayTransport ordering and upgrade the iOS Markdown renderer.",
                lastMessagePreview: "FIFO queue verified across 64 concurrent frames; Markdown table & syntax cards live.",
                activeTurnStartedAt: route == .conversationError ? nil : nowMs - 48_000,
                createdAt: nowMs - 3_600_000,
                updatedAt: nowMs - 12_000
            ),
            SessionSummary(
                id: "sess_release_gate",
                botId: "bot_ops",
                nodeId: "node_linux_ci",
                title: "Production Release Gate Verification",
                projectId: "proj_relay",
                branchName: "release/v0.9.2",
                provider: "gemini-acp",
                model: "gemini-2.5-pro",
                effort: "high",
                status: "awaiting_approval",
                derivedState: .needsYou,
                pendingAttentionCount: 2,
                turnCount: 3,
                stepCount: 7,
                archived: false,
                pinned: true,
                firstUserPreview: "Verify release checksums and prepare deployment command.",
                lastMessagePreview: "Waiting for Hard L2 approval to rotate relay room keys.",
                createdAt: nowMs - 7_200_000,
                updatedAt: nowMs - 180_000
            ),
            SessionSummary(
                id: "sess_qa_matrix",
                botId: "bot_qa",
                nodeId: "node_linux_ci",
                title: "Cross-OS E2E Regression Matrix",
                projectId: "proj_nous",
                workstreamId: "ws_ios_v2",
                branchName: "feat/ios-calm-precision",
                provider: "claude-acp",
                model: "claude-sonnet-4-5",
                effort: "medium",
                status: "idle",
                derivedState: .waitingWakeup,
                pendingWakeupsCount: 1,
                nextWakeupAt: nowMs + 900_000,
                turnCount: 5,
                stepCount: 14,
                archived: false,
                pinned: false,
                firstUserPreview: "Monitor CI matrix and wake up in 15m to summarize results.",
                lastMessagePreview: "Scheduled one-shot wakeup after macOS & Windows runners finish.",
                createdAt: nowMs - 14_400_000,
                updatedAt: nowMs - 900_000
            ),
            SessionSummary(
                id: "sess_research_bench",
                botId: "bot_research",
                nodeId: "node_mac_studio",
                title: "SQLite WAL Transaction Latency Benchmark",
                projectId: "proj_nous",
                provider: "claude-acp",
                model: "claude-haiku-4-5",
                effort: "low",
                status: "idle",
                derivedState: .idle,
                turnCount: 2,
                stepCount: 4,
                archived: false,
                pinned: false,
                firstUserPreview: "Compare per-call sqlite3_open vs persistent actor connection.",
                lastMessagePreview: "Persistent connection + BEGIN IMMEDIATE reduced p99 write time by 82%.",
                createdAt: nowMs - 86_400_000,
                updatedAt: nowMs - 21_600_000
            ),
            SessionSummary(
                id: "sess_archived_old",
                botId: "bot_architect",
                nodeId: "node_mac_studio",
                title: "Initial Crypto Golden Vector Parity",
                projectId: "proj_nous",
                provider: "codex-acp",
                model: "gpt-5.4",
                status: "closed",
                derivedState: .closed,
                turnCount: 6,
                stepCount: 12,
                archived: true,
                pinned: false,
                firstUserPreview: "Verify X25519 + HKDF-SHA256 + AES-GCM parity with TypeScript relay.",
                lastMessagePreview: "All 14 golden vectors matched bit-for-bit.",
                createdAt: nowMs - 86_400_000 * 5,
                updatedAt: nowMs - 86_400_000 * 2
            ),
        ]

        let approvals: [ApprovalRequest] = [
            ApprovalRequest(
                approvalId: "appr_hard_01",
                sessionId: "sess_release_gate",
                botId: "bot_ops",
                nodeId: "node_linux_ci",
                sessionTitle: "Production Release Gate Verification",
                toolName: "shell_exec",
                summary: "Rotate relay staging credentials and prune expired room tombstones",
                commandPreview: """
                set -euo pipefail
                cd /workspace/cloud-relay
                ./scripts/verify-room-checksums.sh --env staging
                rm -rf /var/lib/nous-relay/expired-rooms/*
                systemctl reload nous-relay.service
                """,
                matchedRule: "nous_channel_send",
                matchedSnippet: "rm -rf /var/lib/nous-relay/expired-rooms/*",
                denyAllowSession: true,
                riskTier: .hardL2,
                grantScopeHint: "Security redline confirmations always require single-use Face ID confirmation.",
                level: "L2",
                createdAt: nowMs - 32_000
            ),
            ApprovalRequest(
                approvalId: "appr_soft_02",
                sessionId: showcaseSessionId,
                botId: "bot_architect",
                nodeId: "node_mac_studio",
                sessionTitle: "Calm Precision iOS Overhaul & E2EE Fixes",
                toolName: "git_push",
                summary: "Push verified feature branch feat/ios-calm-precision to origin",
                commandPreview: "git push -u origin feat/ios-calm-precision",
                matchedRule: "git_remote_write",
                matchedSnippet: "git push",
                denyAllowSession: false,
                riskTier: .softL2,
                grantScopeHint: "Granting Session allows git push within this branch session only.",
                level: "L2",
                createdAt: nowMs - 18_000
            ),
            ApprovalRequest(
                approvalId: "appr_soft_03",
                sessionId: showcaseSessionId,
                botId: "bot_qa",
                nodeId: "node_mac_studio",
                sessionTitle: "Calm Precision iOS Overhaul & E2EE Fixes",
                toolName: "gh_pr_comment",
                summary: "Post simulator E2E verification summary comment on pull request",
                commandPreview: "gh pr comment 156 --body 'iOS SwiftPM & Simulator E2E passed.'",
                matchedRule: "github_write",
                matchedSnippet: "gh pr comment",
                denyAllowSession: false,
                riskTier: .softL2,
                grantScopeHint: "Granting Session allows PR comments in this session only.",
                level: "L2",
                createdAt: nowMs - 9_000
            ),
        ]

        let decisions: [DecisionRequest] = [
            DecisionRequest(
                id: "dec_cache_policy",
                sessionId: showcaseSessionId,
                botId: "bot_architect",
                botName: "Architect",
                sessionTitle: "Calm Precision iOS Overhaul & E2EE Fixes",
                title: "Default SQLite File Protection Level",
                contextMd: """
                Background delta sync runs when the phone wakes briefly while locked.
                - `completeUntilFirstUserAuthentication` allows background refresh after first unlock.
                - `complete` blocks SQLite writes whenever the screen locks.
                """,
                question: "Which iOS file protection class should be used for encrypted cache files?",
                options: [
                    DecisionOption(
                        id: "opt_after_first_unlock",
                        label: "After First Unlock (AES-256-GCM)",
                        description: "Keeps payloads AES-GCM encrypted at rest while enabling seamless background delta catch-up.",
                        recommended: true
                    ),
                    DecisionOption(
                        id: "opt_complete_strict",
                        label: "Strict Complete Protection",
                        description: "Blocks all disk reads/writes when locked; defers background sync until unlock.",
                        recommended: false
                    ),
                ],
                multiSelect: false,
                allowCustomText: true,
                status: "pending",
                createdAt: nowMs - 45_000
            ),
        ]

        let failedJobs: [FailedJob] = [
            FailedJob(
                jobId: "job_fail_01",
                runId: "run_win_01",
                sessionId: "sess_qa_matrix",
                botId: "bot_qa",
                nodeId: "node_win_gpu",
                sessionTitle: "Cross-OS E2E Regression Matrix",
                errorText: "NODE_OFFLINE: Win11 Workstation missed 3 consecutive heartbeats during Playwright smoke.",
                finishedAt: nowMs - 600_000,
                createdAt: nowMs - 650_000
            ),
        ]

        let pendingDrafts: [SkillDraftSummary] = [
            SkillDraftSummary(
                id: "draft_ios_tap",
                kind: "invariant",
                sourceSession: showcaseSessionId,
                title: "Guard AVAudioEngine input format before installTap",
                contentMd: "Always assert channelCount > 0 && sampleRate > 0 before calling inputNode.installTap on iOS Simulator.",
                status: "proposed",
                sourceBotName: "Architect",
                createdAt: nowMs - 1_200_000
            ),
        ]

        let inbox = InboxPayload(
            generatedAt: nowMs,
            pendingApprovals: route == .needsYouDecision ? [] : approvals,
            pendingDecisions: decisions,
            pendingDrafts: pendingDrafts,
            pendingTakeovers: [],
            pendingTerminalAttention: [],
            offlineNodes: [nodes[2]],
            failedJobs: failedJobs
        )

        let showcaseMarkdown = """
        ## Reliability Audit & Calm Precision Summary

        Completed the full transport, cache, and UI v2 pass across `NousCore` and `NousApp`.

        ### Verification Matrix

        | Subsystem | Before | After | Status |
        | :--- | :--- | :--- | :---: |
        | Relay Outbound E2EE | Unstructured `Task {}` race | Synchronous FIFO queue | Verified |
        | WS Reconnect | Dropped permanently | Capped backoff `1s..30s` | Verified |
        | SQLite Cache | Per-call open/close | Persistent + `BEGIN IMMEDIATE` | Verified |
        | Privacy Shield | Blurred Face ID prompts | `.background` only | Fixed |

        ### Key Transport Fix

        ```swift
        // Strictly serialize encrypted frames in actor order
        private func enqueueOutboundText(_ text: String) {
            guard let task = wsTask else { return }
            outboundQueue.enqueue(
                text,
                sender: { frameText in
                    try await task.send(.string(frameText))
                },
                onFailure: { [weak self] error in
                    await self?.handleDisconnect(reason: error.localizedDescription, revoked: false)
                }
            )
        }
        ```

        > Relay-to-Direct hot-switches now migrate `/ws/ui` seamlessly without flashing offline.

        Review the full plan in [reader_plan.md](file:///workspace/nous/docs/reader_plan.md) or inspect `apps/ios/NousApp/Views/FilePreviewSheetView.swift:18-26`.

        - [x] Pre-validate `PairingQrPayload.exp` before dialing
        - [x] Preserve `latestPlan` across `view=mobile` delta sync
        - [ ] Complete final Simulator screenshot review
        """

        let showcaseEvents: [SessionEvent] = [
            SessionEvent(
                seq: 1,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "user_msg",
                payload: .object(["text": .string("Audit NousCore transport reliability and upgrade the iOS conversation renderer to Calm Precision v2.")]),
                createdAt: nowMs - 300_000
            ),
            SessionEvent(
                seq: 2,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "thinking",
                payload: .object(["text": .string("Checking RelayTransport send ordering, SmartRouter hot-switch callback, and EncryptedCacheStore transaction boundaries. The biggest risk is unstructured Task{} around wsTask.send after cipher.encrypt increments seq.")]),
                createdAt: nowMs - 280_000
            ),
            SessionEvent(
                seq: 3,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "subagent_spawn",
                payload: .object(["subagentId": .string("sub_1"), "role": .string("Transport Auditor")]),
                createdAt: nowMs - 270_000
            ),
            SessionEvent(
                seq: 4,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "subagent_done",
                payload: .object(["subagentId": .string("sub_1"), "role": .string("Transport Auditor"), "status": .string("completed")]),
                createdAt: nowMs - 250_000
            ),
            SessionEvent(
                seq: 5,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_start",
                payload: .object(["toolCallId": .string("tc_1"), "name": .string("read_file"), "summary": .string("RelayTransport.swift")]),
                createdAt: nowMs - 240_000
            ),
            SessionEvent(
                seq: 6,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_end",
                payload: .object(["toolCallId": .string("tc_1"), "name": .string("read_file"), "durationMs": .number(42), "output": .string("Read 731 lines of RelayTransport.swift")]),
                createdAt: nowMs - 239_000
            ),
            SessionEvent(
                seq: 7,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_start",
                payload: .object(["toolCallId": .string("tc_2"), "name": .string("edit_file"), "summary": .string("Add OutboundTextSendQueue & coalesced connectTask")]),
                createdAt: nowMs - 230_000
            ),
            SessionEvent(
                seq: 8,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_end",
                payload: .object(["toolCallId": .string("tc_2"), "name": .string("edit_file"), "durationMs": .number(118), "output": .string("Applied 3 edits cleanly")]),
                createdAt: nowMs - 229_000
            ),
            SessionEvent(
                seq: 9,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_start",
                payload: .object(["toolCallId": .string("tc_3"), "name": .string("edit_file"), "summary": .string("SyncEngine backoff reconnect & plan preservation")]),
                createdAt: nowMs - 220_000
            ),
            SessionEvent(
                seq: 10,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_end",
                payload: .object(["toolCallId": .string("tc_3"), "name": .string("edit_file"), "durationMs": .number(95), "output": .string("Applied backoff + hot-switch migration")]),
                createdAt: nowMs - 219_000
            ),
            SessionEvent(
                seq: 11,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_start",
                payload: .object(["toolCallId": .string("tc_4"), "name": .string("edit_file"), "summary": .string("EncryptedCacheStore persistent SQLite + BEGIN IMMEDIATE")]),
                createdAt: nowMs - 210_000
            ),
            SessionEvent(
                seq: 12,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_end",
                payload: .object(["toolCallId": .string("tc_4"), "name": .string("edit_file"), "durationMs": .number(84), "output": .string("SQLite transactions verified")]),
                createdAt: nowMs - 209_000
            ),
            SessionEvent(
                seq: 13,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_start",
                payload: .object(["toolCallId": .string("tc_5"), "name": .string("write_file"), "summary": .string("MarkdownBlockParser.swift & CodeSyntaxTokenizer")]),
                createdAt: nowMs - 200_000
            ),
            SessionEvent(
                seq: 14,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_end",
                payload: .object(["toolCallId": .string("tc_5"), "name": .string("write_file"), "durationMs": .number(63), "output": .string("Created MarkdownBlockParser.swift")]),
                createdAt: nowMs - 199_000
            ),
            SessionEvent(
                seq: 15,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_start",
                payload: .object(["toolCallId": .string("tc_6"), "name": .string("run_command"), "summary": .string("swift test --filter NousCoreTests")]),
                createdAt: nowMs - 190_000
            ),
            SessionEvent(
                seq: 16,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "tool_end",
                payload: .object(["toolCallId": .string("tc_6"), "name": .string("run_command"), "durationMs": .number(1380), "output": .string("Executed 24 tests, with 0 failures")]),
                createdAt: nowMs - 188_000
            ),
            SessionEvent(
                seq: 17,
                sessionId: showcaseSessionId,
                turnIndex: 1,
                generation: 1,
                kind: "assistant_final",
                payload: .object(["finalText": .string(showcaseMarkdown)]),
                createdAt: nowMs - 170_000
            ),
        ]

        let cronJobs: [CronJobRecord] = [
            CronJobRecord(
                id: "cron_ci_wakeup",
                name: "CI Matrix Status Check",
                scheduleMode: "once",
                cronExpr: "",
                runAt: nowMs + 900_000,
                kind: "turn",
                botId: "bot_qa",
                sessionId: "sess_qa_matrix",
                enabled: true,
                createdAt: nowMs - 1_800_000
            ),
            CronJobRecord(
                id: "cron_nightly_distill",
                name: "Nightly Friction Distill",
                scheduleMode: "recurring",
                cronExpr: "0 2 * * *",
                timezone: "UTC",
                kind: "compaction",
                botId: "bot_research",
                enabled: true,
                lastRunAt: nowMs - 43_200_000,
                createdAt: nowMs - 86_400_000 * 7
            ),
        ]

        let catalog: [ProviderCatalogEntry] = [
            ProviderCatalogEntry(
                id: "codex-acp",
                label: "OpenAI Codex",
                defaultModel: "gpt-5.4",
                models: [
                    ProviderModelOption(id: "gpt-5.4", label: "GPT-5.4", contextWindowTokens: 200_000),
                    ProviderModelOption(id: "gpt-5.4-mini", label: "GPT-5.4 Mini", contextWindowTokens: 200_000),
                ]
            ),
            ProviderCatalogEntry(
                id: "claude-acp",
                label: "Anthropic Claude",
                defaultModel: "claude-sonnet-4-5",
                models: [
                    ProviderModelOption(id: "claude-opus-4-5", label: "Claude Opus 4.5", contextWindowTokens: 200_000),
                    ProviderModelOption(id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", contextWindowTokens: 200_000),
                ]
            ),
        ]

        let pairedDevices: [ClientDeviceRecord] = [
            ClientDeviceRecord(
                deviceId: hubHome.deviceId,
                label: "Nous iPhone 17 Pro",
                platform: "ios",
                fingerprint: hubHome.deviceFingerprint,
                scopes: ["mobile:read", "mobile:write", "admin"],
                status: "active",
                pairedAt: nowMs - 86_400_000 * 3,
                lastSeenAt: nowMs - 5_000
            ),
            ClientDeviceRecord(
                deviceId: "dev_ipad_studio",
                label: "Studio iPad",
                platform: "ios",
                fingerprint: String(repeating: "e", count: 64),
                scopes: ["mobile:read", "mobile:write"],
                status: "active",
                pairedAt: nowMs - 86_400_000 * 9,
                lastSeenAt: nowMs - 7_200_000
            ),
        ]

        let snapshot = CachedHubSnapshot(
            latestSyncSeq: 418,
            bots: bots,
            nodes: nodes,
            projects: projects,
            workstreams: workstreams,
            sessions: sessions,
            inbox: inbox,
            savedAtMs: nowMs
        )

        let wsIosPrdMd = """
        ## Product Requirements — iOS Companion v2

        Deliver a high-trust mobile cockpit for supervising multi-machine agent fleets from iPhone and iPad.

        ### Core Goals

        - [x] Interactive Workstream Brief & Markdown Docs Reader with native ShareLink
        - [x] Mobile One-Shot Wakeup & Recurring Cron Creator with quick presets
        - [x] Push Quiet Hours (DND) with Hard L2 Approval bypass toggle
        - [ ] Live macOS & Windows CUA frame preview on iPad

        ### Success Criteria

        | Area | Metric | Target |
        | :--- | :--- | :---: |
        | Cold Cache Hydration | Time to first render | `< 50ms` |
        | Markdown Rendering | Tables & syntax blocks | Zero layout clip |
        | Security | Hard L2 approval escape hatches | `0` |
        """

        let wsIosDesignMd = """
        ## Architecture & Transport Design

        All Hub REST calls flow through `SyncEngine` -> `SmartRouter` so Direct LAN/VPN and E2EE Relay behave identically.

        ```swift
        public func fetchWorkstreamDoc(
            workstreamId: String,
            slug: String
        ) async throws -> WorkstreamDoc {
            let transport = try await resolveWithRevocationGuard()
            let res = try await transport.getJSON(
                path: "/api/v1/workstreams/\\(workstreamId)/docs/\\(slug)",
                as: WorkstreamDocResponse.self
            )
            return res.doc
        }
        ```

        > Documents are fetched on demand per slug and cached in view state for instant tab switching.
        """

        let wsIosVerificationMd = """
        ## Verification & QA Checklist

        | Gate | Scope | Status |
        | :--- | :--- | :---: |
        | `swift test` | `NousCoreTests` decoding, encoding & crypto | Passed |
        | `xcodebuild test` | `NousAppUITests` headless Simulator E2E | Passed |
        | `generic/platform=iOS` | Device archive build (`CODE_SIGNING_ALLOWED=NO`) | Passed |

        - [x] Zero signing team IDs committed in project files
        - [x] Zero third-party SPM dependencies
        """

        let wsRelayDesignMd = """
        ## Relay Frame Ordering Design

        Outbox frames are strictly serialized via a synchronous FIFO actor queue after `E2eeTunnelCipher.encrypt` increments the monotonic sequence counter.
        """

        let wsIosDocs: [WorkstreamDoc] = [
            WorkstreamDoc(
                id: "doc_ws_ios_prd",
                workstreamId: "ws_ios_v2",
                slug: "prd",
                title: "Product Requirements",
                authorBotId: "bot_architect",
                updatedAt: nowMs - 3_200_000,
                contentMd: wsIosPrdMd
            ),
            WorkstreamDoc(
                id: "doc_ws_ios_design",
                workstreamId: "ws_ios_v2",
                slug: "design",
                title: "Transport & UI Architecture",
                authorBotId: "bot_architect",
                updatedAt: nowMs - 1_600_000,
                contentMd: wsIosDesignMd
            ),
            WorkstreamDoc(
                id: "doc_ws_ios_verification",
                workstreamId: "ws_ios_v2",
                slug: "verification",
                title: "Verification Matrix",
                authorBotId: "bot_qa",
                updatedAt: nowMs - 420_000,
                contentMd: wsIosVerificationMd
            ),
        ]

        let wsRelayDocs: [WorkstreamDoc] = [
            WorkstreamDoc(
                id: "doc_ws_relay_design",
                workstreamId: "ws_relay_hardening",
                slug: "design",
                title: "FIFO Queue Design",
                authorBotId: "bot_ops",
                updatedAt: nowMs - 2_400_000,
                contentMd: wsRelayDesignMd
            ),
        ]

        let workstreamDetailsById: [String: WorkstreamDetail] = [
            "ws_ios_v2": WorkstreamDetail(
                workstream: workstreams[0],
                docs: wsIosDocs.map {
                    WorkstreamDocSummary(
                        id: $0.id,
                        workstreamId: $0.workstreamId,
                        slug: $0.slug,
                        title: $0.title,
                        authorBotId: $0.authorBotId,
                        byteSize: $0.byteSize,
                        updatedAt: $0.updatedAt
                    )
                },
                sessions: sessions.filter { $0.workstreamId == "ws_ios_v2" }
            ),
            "ws_relay_hardening": WorkstreamDetail(
                workstream: workstreams[1],
                docs: wsRelayDocs.map {
                    WorkstreamDocSummary(
                        id: $0.id,
                        workstreamId: $0.workstreamId,
                        slug: $0.slug,
                        title: $0.title,
                        authorBotId: $0.authorBotId,
                        byteSize: $0.byteSize,
                        updatedAt: $0.updatedAt
                    )
                },
                sessions: sessions.filter { $0.workstreamId == "ws_relay_hardening" }
            ),
        ]

        var workstreamDocsByKey: [String: WorkstreamDoc] = [:]
        for doc in wsIosDocs + wsRelayDocs {
            workstreamDocsByKey["\(doc.workstreamId):\(doc.slug)"] = doc
        }

        let targetTab: CockpitTab
        var targetSessionId: String? = nil
        var targetWorkstreamId: String? = nil
        switch route {
        case .needsYou, .needsYouDecision, .settings, .quickForwardSettings, .shareHandoff, .pairing, .voice, .onboarding, .offline:
            targetTab = .needsYou
        case .sessions, .raceArena, .hubMaintenance:
            targetTab = .sessions
        case .conversation, .conversationTop, .conversationLong, .conversationError, .mermaidShowcase, .visualsShowcase, .sessionInspector, .filePreview, .filePreviewCode, .hubSwitchStress:
            targetTab = .sessions
            targetSessionId = showcaseSessionId
        case .fleet:
            targetTab = .fleet
        case .workstreamDetail:
            targetTab = .fleet
            targetWorkstreamId = "ws_ios_v2"
        }

        var finalEvents = showcaseEvents
        var earlierPagesBySessionId: [String: [[SessionEvent]]] = [:]
        if route == .mermaidShowcase {
            let mermaidMd = """
            ## Mermaid 架构与时序图预览

            ```mermaid
            flowchart TD
              U["用户入口: 新建任务 / 一键派生"] --> CFG["流程配置 Config"]
              CFG -->|L2 审批| APPR{"安全策略校验"}
              APPR -->|通过| RUN["执行任务 Run"]
              APPR -->|拒绝| END["安全终止"]
            ```

            ```mermaid
            sequenceDiagram
              participant 用户
              participant Hub as 控制面 Hub
              participant Node as 执行节点
              用户->>Hub: 发起任务请求
              Hub->>Node: 分发 ACP 会话
              Node-->>Hub: 流式 Delta 输出
              Hub-->>用户: 实时渲染图表
            ```

            ```mermaid
            flowchart TD
              A --> --> B
            ```
            """
            finalEvents = [
                SessionEvent(
                    seq: 1,
                    sessionId: showcaseSessionId,
                    turnIndex: 1,
                    generation: 1,
                    kind: "user_msg",
                    payload: .object(["text": .string("请用 Mermaid 渲染流程图、时序图和异常语法降级示例")]),
                    createdAt: nowMs - 120_000
                ),
                SessionEvent(
                    seq: 2,
                    sessionId: showcaseSessionId,
                    turnIndex: 1,
                    generation: 1,
                    kind: "assistant_final",
                    payload: .object(["text": .string(mermaidMd)]),
                    createdAt: nowMs - 60_000
                ),
            ]
        } else if route == .visualsShowcase {
            let visualsMd = """
            ## SVG 与沙箱可视化预览

            查看工作区矢量文件：[diagram.svg](docs/diagram.svg)

            ```svg
            <svg viewBox="0 0 360 120" xmlns="http://www.w3.org/2000/svg">
              <defs>
                <linearGradient id="nousGrad" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stop-color="#2563EB"/>
                  <stop offset="100%" stop-color="#0F766E"/>
                </linearGradient>
              </defs>
              <rect x="8" y="8" width="344" height="104" rx="14" fill="url(#nousGrad)"/>
              <text x="180" y="54" text-anchor="middle" fill="#FFFFFF" font-size="18" font-weight="700">Nous Vector SVG</text>
              <text x="180" y="82" text-anchor="middle" fill="#E0F2FE" font-size="13">离线安全渲染 · 零网络沙箱</text>
            </svg>
            ```

            ```nous-visual 节点实时概览
            <div style="display:flex;gap:10px;align-items:center;justify-content:space-between;padding:8px 10px;border:1px solid var(--border);border-radius:10px;background:var(--bg-surface);">
              <div>
                <div style="font-weight:700;font-size:14px;">多机控制面 · 在线 3/3</div>
                <div style="color:var(--muted);font-size:12px;">零网络沙箱 · 主题自适应</div>
              </div>
              <span style="padding:4px 10px;border-radius:999px;background:var(--accent);color:#fff;font-size:12px;font-weight:600;">Healthy</span>
            </div>
            ```
            """
            finalEvents = [
                SessionEvent(
                    seq: 1,
                    sessionId: showcaseSessionId,
                    turnIndex: 1,
                    generation: 1,
                    kind: "user_msg",
                    payload: .object(["text": .string("请展示内联 SVG、工作区 .svg 文件预览与沙箱可视化卡片")]),
                    createdAt: nowMs - 120_000
                ),
                SessionEvent(
                    seq: 2,
                    sessionId: showcaseSessionId,
                    turnIndex: 1,
                    generation: 1,
                    kind: "assistant_final",
                    payload: .object(["text": .string(visualsMd)]),
                    createdAt: nowMs - 60_000
                ),
            ]
        } else if route == .conversationLong {
            var longEvents: [SessionEvent] = []
            var seqNum = 21
            let totalTurns = 15
            for turn in 1...totalTurns {
                let userPrompt = "Turn \(turn): Explain subsystem #\(turn) architecture, edge cases, and verification plan in detail."
                longEvents.append(
                    SessionEvent(
                        seq: seqNum,
                        sessionId: showcaseSessionId,
                        turnIndex: turn,
                        generation: 1,
                        kind: "user_msg",
                        payload: .object(["text": .string(userPrompt)]),
                        createdAt: nowMs - Int64((totalTurns + 1 - turn) * 120_000)
                    )
                )
                seqNum += 1

                if turn % 3 == 0 || turn == totalTurns {
                    longEvents.append(
                        SessionEvent(
                            seq: seqNum,
                            sessionId: showcaseSessionId,
                            turnIndex: turn,
                            generation: 1,
                            kind: "thinking",
                            payload: .object([
                                "text": .string("Auditing scroll geometry, UIKit UICollectionView cell reuse, and heterogeneous Markdown row heights for turn \(turn). Confirming zero SwiftUICore prefetch oscillation across rapid upward/downward flings.")
                            ]),
                            createdAt: nowMs - Int64((totalTurns + 1 - turn) * 120_000) + 5_000
                        )
                    )
                    seqNum += 1
                }

                if turn % 2 == 0 || turn == totalTurns {
                    let callIdA = "tc_long_\(turn)_a"
                    let callIdB = "tc_long_\(turn)_b"
                    longEvents.append(
                        SessionEvent(
                            seq: seqNum,
                            sessionId: showcaseSessionId,
                            turnIndex: turn,
                            generation: 1,
                            kind: "tool_start",
                            payload: .object([
                                "toolCallId": .string(callIdA),
                                "name": .string("read_file"),
                                "summary": .string("apps/ios/NousApp/Views/ConversationScrollController.swift"),
                            ]),
                            createdAt: nowMs - Int64((totalTurns + 1 - turn) * 120_000) + 10_000
                        )
                    )
                    seqNum += 1
                    longEvents.append(
                        SessionEvent(
                            seq: seqNum,
                            sessionId: showcaseSessionId,
                            turnIndex: turn,
                            generation: 1,
                            kind: "tool_result",
                            payload: .object([
                                "toolCallId": .string(callIdA),
                                "name": .string("read_file"),
                                "ok": .bool(true),
                                "durationMs": .number(42),
                                "output": .string("Read 420 lines cleanly."),
                            ]),
                            createdAt: nowMs - Int64((totalTurns + 1 - turn) * 120_000) + 12_000
                        )
                    )
                    seqNum += 1
                    longEvents.append(
                        SessionEvent(
                            seq: seqNum,
                            sessionId: showcaseSessionId,
                            turnIndex: turn,
                            generation: 1,
                            kind: "tool_start",
                            payload: .object([
                                "toolCallId": .string(callIdB),
                                "name": .string("run_command"),
                                "summary": .string("swift test --filter ConversationStabilityAndRenderingTests"),
                            ]),
                            createdAt: nowMs - Int64((totalTurns + 1 - turn) * 120_000) + 15_000
                        )
                    )
                    seqNum += 1
                    longEvents.append(
                        SessionEvent(
                            seq: seqNum,
                            sessionId: showcaseSessionId,
                            turnIndex: turn,
                            generation: 1,
                            kind: "tool_result",
                            payload: .object([
                                "toolCallId": .string(callIdB),
                                "name": .string("run_command"),
                                "ok": .bool(true),
                                "durationMs": .number(318),
                                "output": .string("Test Suite 'ConversationStabilityAndRenderingTests' passed."),
                            ]),
                            createdAt: nowMs - Int64((totalTurns + 1 - turn) * 120_000) + 18_000
                        )
                    )
                    seqNum += 1
                }

                let turnBody: String
                if turn == totalTurns {
                    turnBody = """
                    ## Turn \(totalTurns) Summary — Final Milestone

                    Final bottom message settled cleanly with all blocks rendered and zero blank viewport culling.

                    | Verification Gate | Target | Status |
                    | :--- | :--- | :---: |
                    | UIKit-backed List Container | Zero `_LazyLayoutViewCache` | Verified |
                    | Edge-to-Edge Zebra Table Fill | Zero per-cell seam | Verified |
                    | Post-Scroll Main Thread CPU | < 10% within 2s | Verified |
                    | Consecutive Top Pagination | Preserves anchor | Verified |

                    - Verified `.defaultScrollAnchor(.bottom, for: .initialOffset)` on initial entry
                    - Verified deterministic `ScrollViewProxy.scrollTo` after long upward scroll
                    - Verified native `UITextView` partial text selection sheet

                    ```swift
                    List {
                        conversationTimelineContent(proxy: proxy)
                    }
                    .listStyle(.plain)
                    ```
                    """
                } else {
                    turnBody = """
                    ### Subsystem #\(turn) Detailed Analysis

                    Detailed engineering breakdown for turn \(turn) covering state transitions, persistence guarantees, and cross-platform invariants across Swift, TypeScript, and Rust.

                    > [!NOTE]
                    > Turn \(turn) validates tall multi-screen heterogeneous Markdown rows combining callouts, zebra-striped tables, fenced code blocks, and nested lists inside a UIKit-backed `List`.

                    | Check | Subsystem Scope | Target Budget | Result |
                    | :--- | :--- | :--- | :---: |
                    | Invariant \(turn).A | Strict ordering & generation fencing | < 16ms frame | Verified |
                    | Invariant \(turn).B | Memory & WKWebView pool cap | <= 2 active | Verified |
                    | Invariant \(turn).C | Edge-to-edge zebra table fill | Seamless | Verified |
                    | Invariant \(turn).D | Top pagination anchor stability | Zero jump | Verified |

                    - Step \(turn).1: Validate protocol schema compatibility across Hub and mobile clients
                    - Step \(turn).2: Confirm deterministic scroll height measurements with UIKit `List`
                    - Step \(turn).3: Ensure light and dark mode contrast tokens stay above WCAG AA
                    - Step \(turn).4: Stress-test multi-screen Markdown rows during rapid upward and downward flings

                    ```swift
                    struct Subsystem\(turn)Checkpoint: Sendable, Equatable {
                        let turnIndex: Int
                        let distanceFromBottom: Double
                        let isPinnedToBottom: Bool

                        func shouldPreserveAnchor(offsetY: Double) -> Bool {
                            offsetY < 320 && !isPinnedToBottom
                        }
                    }
                    ```

                    Additional context paragraph for turn \(turn): ensuring heterogeneous row heights exceeding a full viewport height scroll smoothly at 60–120fps without triggering SwiftUI `LazyVStack` prefetch oscillation or main-thread CPU lockups.
                    """
                }
                longEvents.append(
                    SessionEvent(
                        seq: seqNum,
                        sessionId: showcaseSessionId,
                        turnIndex: turn,
                        generation: 1,
                        kind: "assistant_final",
                        payload: .object(["finalText": .string(turnBody)]),
                        createdAt: nowMs - Int64((totalTurns + 1 - turn) * 120_000) + 35_000
                    )
                )
                seqNum += 1
            }
            finalEvents = longEvents
            let earlierPage1: [SessionEvent] = [
                SessionEvent(
                    seq: 11,
                    sessionId: showcaseSessionId,
                    turnIndex: -1,
                    generation: 1,
                    kind: "user_msg",
                    payload: .object(["text": .string("Earlier Page 1: Audit transport handshake reconnects")]),
                    createdAt: nowMs - 14 * 120_000
                ),
                SessionEvent(
                    seq: 12,
                    sessionId: showcaseSessionId,
                    turnIndex: -1,
                    generation: 1,
                    kind: "assistant_final",
                    payload: .object(["finalText": .string("### Earlier History Page 1 Loaded\n\nVerified first prepend page preserves reading anchor cleanly without blanking.")]),
                    createdAt: nowMs - 14 * 120_000 + 25_000
                ),
                SessionEvent(
                    seq: 13,
                    sessionId: showcaseSessionId,
                    turnIndex: 0,
                    generation: 1,
                    kind: "user_msg",
                    payload: .object(["text": .string("Earlier Page 1: Summarize queue replay invariants")]),
                    createdAt: nowMs - 13 * 120_000
                ),
                SessionEvent(
                    seq: 14,
                    sessionId: showcaseSessionId,
                    turnIndex: 0,
                    generation: 1,
                    kind: "assistant_final",
                    payload: .object(["finalText": .string("Offline FIFO queue replay verified with stable idempotency keys.")]),
                    createdAt: nowMs - 13 * 120_000 + 25_000
                ),
            ]
            let earlierPage2: [SessionEvent] = [
                SessionEvent(
                    seq: 1,
                    sessionId: showcaseSessionId,
                    turnIndex: -3,
                    generation: 1,
                    kind: "user_msg",
                    payload: .object(["text": .string("Earlier Page 2: Initial architecture kickoff")]),
                    createdAt: nowMs - 16 * 120_000
                ),
                SessionEvent(
                    seq: 2,
                    sessionId: showcaseSessionId,
                    turnIndex: -3,
                    generation: 1,
                    kind: "assistant_final",
                    payload: .object(["finalText": .string("### Earlier History Page 2 Loaded\n\nConsecutive top pagination succeeded without deadlocking.")]),
                    createdAt: nowMs - 16 * 120_000 + 25_000
                ),
            ]
            earlierPagesBySessionId[showcaseSessionId] = [earlierPage1, earlierPage2]
        } else if route == .conversationError {
            finalEvents.append(
                SessionEvent(
                    seq: 18,
                    sessionId: showcaseSessionId,
                    turnIndex: 2,
                    generation: 1,
                    kind: "user_msg",
                    payload: .object(["text": .string("Re-run the Simulator verification matrix after adjusting cache headers.")]),
                    createdAt: nowMs - 60_000
                )
            )
            finalEvents.append(
                SessionEvent(
                    seq: 19,
                    sessionId: showcaseSessionId,
                    turnIndex: 2,
                    generation: 1,
                    kind: "error",
                    payload: .object(["message": .string("PROVIDER_TIMEOUT: Upstream stream disconnected before final chunk.")]),
                    createdAt: nowMs - 30_000
                )
            )
        }

        let initialConnection: ConnectionStatus = (route == .offline)
            ? ConnectionStatus(badge: .offline)
            : (route == .settings
                ? ConnectionStatus(badge: .directVpn, rttMs: 14, endpointDescription: "http://100.64.10.22:8788")
                : ConnectionStatus(badge: .directLan, rttMs: 9, endpointDescription: "http://192.168.1.42:8788"))

        let showcaseReaderPlanMd = """
        # Mobile File & Markdown Reader Plan

        A reading-first document previewer built for reviewing RFCs, architecture plans, diffs, and source code directly on iPhone and iPad over Direct LAN or E2EE Relay.

        > [!NOTE]
        > All endpoints reuse the existing Hub file-preview routes (`/api/v1/sessions/:id/files/preview`, `/raw`, and `/open`) with strict `allowedRoots` enforcement.

        ## Reading Experience & Typography

        Long-form Markdown documents use generous margins (`18pt` on iPhone, centered `740pt` column on iPad), balanced Chinese/English line spacing, and persisted font-size presets.

        > [!TIP]
        > Tap the Outline icon in the toolbar to jump directly to any section, or open [architecture.md](./architecture.md) to test nested document push navigation.

        ### Supported Content Formats

        | Format | Renderer | Highlights |
        | :--- | :--- | :--- |
        | Markdown | Native AST Reader | GitHub Callouts, TOC, Find-in-Doc |
        | Source Code | Virtualized `LazyVStack` | Line numbers, `#L` highlight, Wrap |
        | Images | ImageIO Downsampled Canvas | Pinch, double-tap zoom, E2EE safe |
        | PDF | Native `PDFKit` | Continuous scroll, selection, Share |

        ## Code & Security Invariants

        > [!WARNING]
        > Never fabricate synthetic `ack` frames or expose `.env` / `.git` paths. Sensitive files are blocked server-side with `SENSITIVE_FILE_BLOCKED`.

        ```swift
        // Virtualized line-numbered code row with #L range highlight
        let highlightRange = startLine...max(startLine, endLine ?? startLine)
        ```

        > [!IMPORTANT]
        > Binary previews stream raw bytes through `HubTransport` so E2EE Relay connections never leak unauthenticated URLs.

        ## Verification Checklist

        - [x] Pure-Swift `ClickableFileRefParser` with strict scheme & traversal guards
        - [x] GitHub Alert Callouts (`NOTE`, `TIP`, `IMPORTANT`, `WARNING`, `CAUTION`)
        - [x] Virtualized line-numbered syntax viewer with `#L` auto-scroll
        - [ ] Capture Light & Dark Simulator verification snapshots
        """

        let showcaseArchitectureMd = """
        # File Preview Transport Architecture

        Documents resolve automatically against the active session's `nodeId` and `worktreePath`.

        > [!CAUTION]
        > Relative path traversal (`..`) and dangerous schemes (`javascript:`, `data:`) are rejected before any request leaves the device.

        ## Request Pipeline

        1. `ClickableFileRefParser` normalizes `file://`, POSIX, Windows, and repo-relative refs.
        2. `SyncEngine.fetchFilePreview` routes over `SmartRouter` (Direct LAN or E2EE Relay).
        3. `FilePreviewSheetView` renders Markdown, Code, Image, or PDF natively.
        """

        let showcaseSwiftCode = """
        import NousCore
        import SwiftUI

        /// Lightweight preview of a Swift source file rendered in the virtualized code viewer.
        struct FilePreviewSample {
            let path: String
            let startLine: Int?
            let endLine: Int?

            func formattedRef() -> String {
                guard let startLine else { return path }
                if let endLine, endLine != startLine {
                    return "\\(path)#L\\(startLine)-L\\(endLine)"
                }
                return "\\(path)#L\\(startLine)"
            }
        }

        // Highlighted target block (#L18-L26)
        enum ReaderMode: String, Sendable {
            case rendered
            case rawSource
            case code
            case image
            case pdf
        }

        func formatByteCount(_ bytes: Int) -> String {
            if bytes >= 1024 {
                return String(format: "%.1f KB", Double(bytes) / 1024.0)
            }
            return "\\(bytes) B"
        }
        """

        let showcaseVectorSvg = """
        <svg viewBox="0 0 400 160" xmlns="http://www.w3.org/2000/svg">
          <rect x="10" y="10" width="380" height="140" rx="16" fill="#1E293B" stroke="#60A5FA" stroke-width="2"/>
          <circle cx="64" cy="80" r="24" fill="#2563EB"/>
          <text x="108" y="72" fill="#F8FAFC" font-size="18" font-weight="700">diagram.svg · 工作区矢量预览</text>
          <text x="108" y="100" fill="#94A3B8" font-size="13">支持缩放、透明棋盘与 XML 源码切换</text>
        </svg>
        """

        let showcaseFilePreviews: [String: FilePreviewResponse] = [
            "docs/diagram.svg": FilePreviewResponse(
                nodeId: "node_mac_studio",
                path: "/workspace/nous/docs/diagram.svg",
                name: "diagram.svg",
                ext: ".svg",
                kind: .image,
                mimeType: "image/svg+xml",
                language: "xml",
                size: showcaseVectorSvg.utf8.count,
                mtimeMs: nowMs - 60_000,
                truncated: false,
                tooLarge: false,
                maxBytes: 262_144,
                lineCount: showcaseVectorSvg.components(separatedBy: "\n").count,
                content: showcaseVectorSvg,
                rawUrl: "/api/v1/sessions/sess_showcase_main/files/raw?path=%2Fworkspace%2Fnous%2Fdocs%2Fdiagram.svg"
            ),
            "/workspace/nous/docs/diagram.svg": FilePreviewResponse(
                nodeId: "node_mac_studio",
                path: "/workspace/nous/docs/diagram.svg",
                name: "diagram.svg",
                ext: ".svg",
                kind: .image,
                mimeType: "image/svg+xml",
                language: "xml",
                size: showcaseVectorSvg.utf8.count,
                mtimeMs: nowMs - 60_000,
                truncated: false,
                tooLarge: false,
                maxBytes: 262_144,
                lineCount: showcaseVectorSvg.components(separatedBy: "\n").count,
                content: showcaseVectorSvg,
                rawUrl: "/api/v1/sessions/sess_showcase_main/files/raw?path=%2Fworkspace%2Fnous%2Fdocs%2Fdiagram.svg"
            ),
            "/workspace/nous/docs/reader_plan.md": FilePreviewResponse(
                nodeId: "node_mac_studio",
                path: "/workspace/nous/docs/reader_plan.md",
                name: "reader_plan.md",
                ext: ".md",
                kind: .markdown,
                mimeType: "text/markdown",
                language: "markdown",
                size: showcaseReaderPlanMd.utf8.count,
                mtimeMs: nowMs - 120_000,
                truncated: false,
                tooLarge: false,
                maxBytes: 262_144,
                lineCount: showcaseReaderPlanMd.components(separatedBy: "\n").count,
                content: showcaseReaderPlanMd,
                rawUrl: "/api/v1/sessions/sess_showcase_main/files/raw?path=%2Fworkspace%2Fnous%2Fdocs%2Freader_plan.md"
            ),
            "docs/reader_plan.md": FilePreviewResponse(
                nodeId: "node_mac_studio",
                path: "/workspace/nous/docs/reader_plan.md",
                name: "reader_plan.md",
                ext: ".md",
                kind: .markdown,
                mimeType: "text/markdown",
                language: "markdown",
                size: showcaseReaderPlanMd.utf8.count,
                mtimeMs: nowMs - 120_000,
                truncated: false,
                tooLarge: false,
                maxBytes: 262_144,
                lineCount: showcaseReaderPlanMd.components(separatedBy: "\n").count,
                content: showcaseReaderPlanMd,
                rawUrl: "/api/v1/sessions/sess_showcase_main/files/raw?path=%2Fworkspace%2Fnous%2Fdocs%2Freader_plan.md"
            ),
            "/workspace/nous/docs/architecture.md": FilePreviewResponse(
                nodeId: "node_mac_studio",
                path: "/workspace/nous/docs/architecture.md",
                name: "architecture.md",
                ext: ".md",
                kind: .markdown,
                mimeType: "text/markdown",
                language: "markdown",
                size: showcaseArchitectureMd.utf8.count,
                mtimeMs: nowMs - 300_000,
                truncated: false,
                tooLarge: false,
                maxBytes: 262_144,
                lineCount: showcaseArchitectureMd.components(separatedBy: "\n").count,
                content: showcaseArchitectureMd,
                rawUrl: "/api/v1/sessions/sess_showcase_main/files/raw?path=%2Fworkspace%2Fnous%2Fdocs%2Farchitecture.md"
            ),
            "apps/ios/NousApp/Views/FilePreviewSheetView.swift": FilePreviewResponse(
                nodeId: "node_mac_studio",
                path: "/workspace/nous/apps/ios/NousApp/Views/FilePreviewSheetView.swift",
                name: "FilePreviewSheetView.swift",
                ext: ".swift",
                kind: .text,
                mimeType: "text/x-swift",
                language: "swift",
                size: showcaseSwiftCode.utf8.count,
                mtimeMs: nowMs - 90_000,
                truncated: false,
                tooLarge: false,
                maxBytes: 262_144,
                lineCount: showcaseSwiftCode.components(separatedBy: "\n").count,
                content: showcaseSwiftCode,
                rawUrl: "/api/v1/sessions/sess_showcase_main/files/raw?path=%2Fworkspace%2Fnous%2Fapps%2Fios%2FNousApp%2FViews%2FFilePreviewSheetView.swift"
            ),
            "README.md": FilePreviewResponse(
                nodeId: "node_mac_studio",
                path: "/workspace/nous/README.md",
                name: "README.md",
                ext: ".md",
                kind: .markdown,
                mimeType: "text/markdown",
                language: "markdown",
                size: showcaseReaderPlanMd.utf8.count,
                mtimeMs: nowMs - 600_000,
                truncated: false,
                tooLarge: false,
                maxBytes: 262_144,
                lineCount: showcaseReaderPlanMd.components(separatedBy: "\n").count,
                content: showcaseReaderPlanMd,
                rawUrl: "/api/v1/sessions/sess_showcase_main/files/raw?path=%2Fworkspace%2Fnous%2FREADME.md"
            ),
        ]

        let showcaseWorkspaceTrees: [String: WorkspaceTreeResponse] = [
            "": WorkspaceTreeResponse(
                relPath: "",
                entries: [
                    WorkspaceTreeEntry(name: "docs", path: "docs", kind: .dir),
                    WorkspaceTreeEntry(name: "apps", path: "apps", kind: .dir),
                    WorkspaceTreeEntry(name: "README.md", path: "README.md", kind: .file, size: 4_820),
                    WorkspaceTreeEntry(name: "package.json", path: "package.json", kind: .file, size: 1_920),
                ],
                truncated: false
            ),
            "docs": WorkspaceTreeResponse(
                relPath: "docs",
                entries: [
                    WorkspaceTreeEntry(name: "reader_plan.md", path: "docs/reader_plan.md", kind: .file, size: showcaseReaderPlanMd.utf8.count),
                    WorkspaceTreeEntry(name: "architecture.md", path: "docs/architecture.md", kind: .file, size: showcaseArchitectureMd.utf8.count),
                ],
                truncated: false
            ),
            "apps": WorkspaceTreeResponse(
                relPath: "apps",
                entries: [
                    WorkspaceTreeEntry(
                        name: "FilePreviewSheetView.swift",
                        path: "apps/ios/NousApp/Views/FilePreviewSheetView.swift",
                        kind: .file,
                        size: showcaseSwiftCode.utf8.count
                    ),
                ],
                truncated: false
            ),
        ]

        let showcaseFileRawData: [String: Data] = [
            "docs/diagram.svg": Data(showcaseVectorSvg.utf8),
            "/workspace/nous/docs/diagram.svg": Data(showcaseVectorSvg.utf8),
        ]

        let showcaseObservatoryByRange: [ObservatoryRange: ObservatoryOverview] = [
            .h24: ObservatoryOverview(
                generatedAt: nowMs - 15_000,
                filters: ObservatoryQueryFilter(range: .h24, rangeHours: 24),
                tokens: ObservatoryTokensSummary(
                    totalInput: 162_400,
                    totalCached: 126_672,
                    totalOutput: 21_800,
                    cacheHitRatio: 0.78,
                    uncachedInput: 35_728,
                    weightedCostUnits: 57_528,
                    estimatedCostUsd: 1.48
                ),
                sessions: ObservatoryStatusCounts(total: 6, byStatus: ["running": 2, "idle": 3, "error": 1]),
                jobs: ObservatoryJobCounts(total: 18, byState: ["running": 2, "failed": 1, "completed": 15]),
                byBot: [
                    ObservatoryBotUsageSummary(
                        botId: "bot_architect",
                        name: "Architect",
                        slug: "architect",
                        sessionCount: 3,
                        uncachedInput: 21_200,
                        cachedInput: 84_000,
                        output: 14_200,
                        grossInput: 105_200,
                        cacheHitRatio: 0.80,
                        estimatedCostUsd: 0.96
                    ),
                ]
            ),
            .d7: ObservatoryOverview(
                generatedAt: nowMs - 15_000,
                filters: ObservatoryQueryFilter(range: .d7, rangeHours: 168),
                tokens: ObservatoryTokensSummary(
                    totalInput: 1_240_000,
                    totalCached: 917_600,
                    totalOutput: 186_000,
                    cacheHitRatio: 0.74,
                    uncachedInput: 322_400,
                    weightedCostUnits: 508_400,
                    estimatedCostUsd: 9.82
                ),
                sessions: ObservatoryStatusCounts(total: 24, byStatus: ["running": 2, "idle": 20, "error": 2]),
                jobs: ObservatoryJobCounts(total: 92, byState: ["running": 2, "failed": 3, "completed": 87]),
                byBot: []
            ),
        ]

        let showcaseAnomalies: [AgentAnomalyRecord] = [
            AgentAnomalyRecord(
                id: "anom_tool_loop_01",
                kind: .toolErrorLoop,
                severity: .critical,
                status: .open,
                title: "Repeated Shell Tool Error Loop",
                summary: "Command exited non-zero 4 consecutive times while validating SwiftPM package manifest.",
                botId: "bot_architect",
                botName: "Architect",
                botSlug: "architect",
                sessionId: showcaseSessionId,
                rootSessionId: showcaseSessionId,
                sessionTitle: "Calm Precision iOS Overhaul & E2EE Fixes",
                occurrenceCount: 4,
                firstSeenAt: nowMs - 900_000,
                lastSeenAt: nowMs - 120_000
            ),
            AgentAnomalyRecord(
                id: "anom_cache_drop_02",
                kind: .cacheCollapse,
                severity: .warning,
                status: .open,
                title: "Prompt Cache Hit Ratio Drop",
                summary: "Cache hit ratio dropped from 84% baseline to 21% across 2 consecutive turns.",
                botId: "bot_qa",
                botName: "Verifier",
                botSlug: "verifier",
                sessionId: "sess_qa_matrix",
                rootSessionId: "sess_qa_matrix",
                sessionTitle: "Cross-OS E2E Regression Matrix",
                occurrenceCount: 2,
                firstSeenAt: nowMs - 1_800_000,
                lastSeenAt: nowMs - 300_000
            ),
            AgentAnomalyRecord(
                id: "anom_stalled_03",
                kind: .stalledRun,
                severity: .info,
                status: .resolved,
                title: "Recovered Idle Wait",
                summary: "Turn waited on remote build artifact and resumed automatically.",
                botId: "bot_ops",
                botName: "Ops Pilot",
                botSlug: "ops",
                sessionId: "sess_release_gate",
                rootSessionId: "sess_release_gate",
                occurrenceCount: 1,
                firstSeenAt: nowMs - 7_200_000,
                lastSeenAt: nowMs - 3_600_000,
                resolvedAt: nowMs - 3_000_000
            ),
        ]

        let showcasePromptTemplates: [PromptTemplateDetail] = [
            PromptTemplateDetail(
                slug: "code-review",
                title: "Structured Code Review",
                description: "Audit branch changes for correctness, concurrency safety, and edge cases.",
                category: .review,
                scope: .builtin,
                body: "Review branch {{branch}} focusing on {{focus}}. Flag any regressions against {{base_ref}} with concrete fixes.",
                variables: [
                    PromptTemplateVariable(name: "branch", label: "Branch", defaultValue: "feat/ios-ops", required: true),
                    PromptTemplateVariable(name: "focus", label: "Focus Area", defaultValue: "Swift 6 concurrency", required: true),
                    PromptTemplateVariable(name: "base_ref", label: "Base Ref", defaultValue: "origin/main", required: false),
                ]
            ),
            PromptTemplateDetail(
                slug: "incident-triage",
                title: "Anomaly Triage Plan",
                description: "Inspect recurring tool failures and propose a minimal root-cause fix.",
                category: .ops,
                scope: .global,
                body: "Triage anomaly {{anomaly_kind}} in service {{service}} and provide a minimal rollback-safe remediation checklist.",
                variables: [
                    PromptTemplateVariable(name: "anomaly_kind", label: "Anomaly Kind", defaultValue: "TOOL_ERROR_LOOP", required: true),
                    PromptTemplateVariable(name: "service", label: "Service", defaultValue: "hub", required: true),
                ]
            ),
            PromptTemplateDetail(
                slug: "quick-summary",
                title: "Concise Status Summary",
                description: "Summarize current progress, open risks, and next verification step.",
                category: .planning,
                scope: .bot,
                body: "Summarize current progress in 3 bullet points, call out any blockers, and list the next verification command.",
                variables: []
            ),
        ]

        let showcaseMemoryCards: [MemoryCardDetail] = [
            MemoryCardDetail(
                scope: .global,
                scopeId: nil,
                scopeLabel: "global",
                category: .preference,
                key: "code.style-conventions",
                summary: "Prefer small focused files, strict typing, and deterministic tests.",
                content: "## Coding Preferences\n\n- Keep shared-view diffs minimal to prevent rebase conflicts.\n- Always add unit tests for forward-compatible decoding.\n- Support both Light and Dark mode tokens.",
                tags: ["swift", "architecture"],
                updatedAt: "2026-12-28",
                verifiedAt: "2026-12-28",
                byteSize: 196,
                hitCount: 12
            ),
            MemoryCardDetail(
                scope: .bot,
                scopeId: "architect",
                scopeLabel: "Architect",
                category: .pitfall,
                key: "ios.transport-pipeline",
                summary: "Always reuse SyncEngine withTransportRetry instead of throwaway SmartRouter.",
                content: "## Transport Pitfall\n\nNever instantiate ad-hoc `SmartRouter` objects in feature extensions. Always route through `SyncEngine.withTransportRetry` or `executeWithRevocationGuard` so revocation checks and hot-switch retries stay unified.",
                tags: ["ios", "sync"],
                updatedAt: "2026-12-29",
                verifiedAt: "2026-12-29",
                byteSize: 248,
                hitCount: 5,
                botId: "architect"
            ),
            MemoryCardDetail(
                scope: .project,
                scopeId: "proj_nous",
                scopeLabel: "nous",
                category: .env,
                key: "sim.headless-verify",
                summary: "Use headless Simulator xcodebuild with CODE_SIGNING_ALLOWED=NO.",
                content: "## Headless Simulator Verification\n\nRun `swift test` inside `apps/ios/Packages/NousCore` and headless `xcodebuild test` against iOS Simulator without opening Simulator GUI.",
                tags: ["ci", "simulator"],
                updatedAt: "2026-12-27",
                verifiedAt: "2026-12-27",
                isStale: true,
                byteSize: 184,
                hitCount: 9,
                projectId: "proj_nous"
            ),
        ]

        let showcaseMemoryQuotas = MemoryQuotasSnapshot(
            global: MemoryScopeQuotaUsage(used: 1, limit: 30, pitfallUsed: 0, pitfallLimit: 10),
            projects: ["proj_nous": MemoryScopeQuotaUsage(used: 1, limit: 30, pitfallUsed: 0, pitfallLimit: 10, label: "nous")],
            bots: ["architect": MemoryScopeQuotaUsage(used: 1, limit: 30, pitfallUsed: 1, pitfallLimit: 10, label: "Architect")]
        )

        let showcaseNativeCapabilities: [String: ProviderNativeCapabilitiesSnapshot] = [
            showcaseSessionId: ProviderNativeCapabilitiesSnapshot(
                provider: "codex-acp",
                source: "live",
                availableCommands: [
                    ProviderSlashCommand(
                        name: "plan",
                        description: "Toggle read-only Plan mode before editing files",
                        tier: .workflow,
                        action: .modeToggle,
                        semanticTags: ["plan"],
                        targetModeId: "plan"
                    ),
                    ProviderSlashCommand(
                        name: "compact",
                        description: "Compact conversation context in-place",
                        tier: .workflow,
                        action: .immediate,
                        semanticTags: ["compact"]
                    ),
                    ProviderSlashCommand(
                        name: "code-review",
                        description: "Review branch changes for correctness and regressions",
                        inputHint: "<branch or PR>",
                        tier: .workflow,
                        action: .promptPrefix,
                        semanticTags: ["review"]
                    ),
                    ProviderSlashCommand(
                        name: "status",
                        description: "Show provider session status and limits",
                        tier: .info,
                        action: .immediate,
                        semanticTags: ["quota", "status"]
                    ),
                    ProviderSlashCommand(
                        name: "audit-security",
                        description: "Run static security and secret-isolation audit skill",
                        inputHint: "<target path>",
                        tier: .skill,
                        action: .promptPrefix,
                        semanticTags: ["security", "skill"]
                    ),
                ],
                availableModes: [
                    ProviderMode(id: "default", name: "Default", semantic: .default, requiresWritePermission: false),
                    ProviderMode(id: "plan", name: "Plan", description: "Read-only architecture mode", semantic: .plan, requiresWritePermission: false),
                ],
                currentModeId: "default",
                supportsCompact: true,
                updatedAt: nowMs - 10_000
            ),
        ]

        let labSessionId = "sess_lab_intranet_main"
        let labBot = BotSummary(
            id: "bot_lab_ops",
            name: "Lab Maintainer",
            slug: "lab-ops",
            description: "Intranet cluster diagnostics & verification agent.",
            defaultProjectId: "proj_lab",
            defaultNodeId: "node_lab_linux",
            defaultProvider: "claude-acp",
            defaultModel: "claude-sonnet-4-5",
            defaultEffort: "medium"
        )
        let labNode = NodeSummary(
            id: "node_lab_linux",
            name: "Lab Linux Box",
            platform: "linux",
            arch: "x86_64",
            status: "online",
            capabilities: NodeCapabilities(acpProviders: ["claude-acp"]),
            lastHeartbeat: nowMs - 4_000,
            cpuLoadPct: 14,
            memoryUsedMb: 4_096,
            agentVersion: "0.9.4"
        )
        let labSession = SessionSummary(
            id: labSessionId,
            botId: labBot.id,
            nodeId: labNode.id,
            title: "Lab Intranet Diagnostics",
            provider: "claude-acp",
            model: "claude-sonnet-4-5",
            status: "idle",
            derivedState: .idle,
            turnCount: 3,
            stepCount: 6,
            pinned: true,
            lastMessagePreview: "Lab Intranet conversation hydrated cleanly.",
            createdAt: nowMs - 300_000,
            updatedAt: nowMs - 5_000
        )
        let hubWorkSnapshot = CachedHubSnapshot(
            latestSyncSeq: 91,
            bots: [labBot],
            nodes: [labNode],
            projects: [],
            workstreams: [],
            sessions: [labSession],
            inbox: .empty,
            savedAtMs: nowMs
        )
        let hubWorkEvents: [SessionEvent] = (1...6).flatMap { turn -> [SessionEvent] in
            let baseSeq = (turn - 1) * 2 + 1
            return [
                SessionEvent(
                    seq: baseSeq,
                    eventId: "lab_u_\(turn)",
                    sessionId: labSessionId,
                    turnIndex: turn,
                    generation: 1,
                    kind: "user_msg",
                    payload: .object(["text": .string("Check intranet service health round \(turn).")]),
                    createdAt: nowMs - Int64((7 - turn) * 15_000)
                ),
                SessionEvent(
                    seq: baseSeq + 1,
                    eventId: "lab_a_\(turn)",
                    sessionId: labSessionId,
                    turnIndex: turn,
                    generation: 1,
                    kind: "assistant_final",
                    payload: .object([
                        "finalText": .string(
                            turn == 6
                                ? "Lab Intranet conversation hydrated cleanly."
                                : "Round \(turn) passed with zero transport errors."
                        ),
                    ]),
                    createdAt: nowMs - Int64((7 - turn) * 15_000 - 3_000)
                ),
            ]
        }

        let showcaseSnapshotsByHubId: [String: CachedHubSnapshot] = (route == .hubSwitchStress)
            ? [hubHome.id: snapshot, hubWork.id: hubWorkSnapshot]
            : [:]
        let showcaseDefaultSessionIdByHubId: [String: String] = (route == .hubSwitchStress)
            ? [hubHome.id: showcaseSessionId, hubWork.id: labSessionId]
            : [:]
        var showcaseEventsBySessionId: [String: [SessionEvent]] = [showcaseSessionId: finalEvents]
        if route == .hubSwitchStress {
            showcaseEventsBySessionId[labSessionId] = hubWorkEvents
        }

        store.loadShowcaseState(
            hubs: [hubHome, hubWork],
            activeHubId: hubHome.id,
            connectionStatus: initialConnection,
            snapshot: snapshot,
            eventsBySessionId: showcaseEventsBySessionId,
            earlierPagesBySessionId: earlierPagesBySessionId,
            snapshotsByHubId: showcaseSnapshotsByHubId,
            defaultSessionIdByHubId: showcaseDefaultSessionIdByHubId,
            cronJobs: cronJobs,
            providerCatalog: catalog,
            pairedDevices: pairedDevices,
            workstreamDetailsById: workstreamDetailsById,
            workstreamDocsByKey: workstreamDocsByKey,
            filePreviewsByPath: showcaseFilePreviews,
            fileRawDataByPath: showcaseFileRawData,
            workspaceTreesByKey: showcaseWorkspaceTrees,
            observatoryByRange: showcaseObservatoryByRange,
            anomalies: showcaseAnomalies,
            promptTemplates: showcasePromptTemplates,
            memoryCards: showcaseMemoryCards,
            memoryQuotas: showcaseMemoryQuotas,
            nativeCapabilitiesBySessionId: showcaseNativeCapabilities,
            selectedTab: targetTab,
            selectedSessionId: targetSessionId,
            selectedWorkstreamId: targetWorkstreamId
        )

        // Hydrate deterministic Multi-Lane Races, Active L2 Approval Grants & Hub Drain fixtures
        let showcaseRaces: [SessionRaceRecord] = (route == .raceArena || route == .hubMaintenance)
            ? [
                SessionRaceRecord(
                    id: "race_showcase_blind_01",
                    title: "Optimize Relay FIFO Frame Scheduler",
                    initialPrompt: "Compare two independent fixes for concurrent outbound E2EE sequence ordering and benchmark latency.",
                    sourceSessionId: showcaseSessionId,
                    parentSessionId: showcaseSessionId,
                    workstreamId: "ws_ios_v2",
                    projectId: "proj_nous",
                    isolationMode: .newWorktree,
                    blindMode: true,
                    blindRevealedAt: nil,
                    status: .running,
                    createdAt: nowMs - 240_000,
                    updatedAt: nowMs - 8_000,
                    lanes: [
                        SessionRaceLaneRecord(
                            raceId: "race_showcase_blind_01",
                            laneId: "lane_a",
                            laneIndex: 0,
                            label: "Architect · gpt-5.4",
                            blindAlias: "Lane A",
                            botId: "bot_architect",
                            botName: "Architect",
                            nodeId: "node_mac_studio",
                            sessionId: showcaseSessionId,
                            provider: "codex-acp",
                            model: "gpt-5.4",
                            effort: "high",
                            branchName: "race/fifo-lane-a",
                            status: .active,
                            createdAt: nowMs - 240_000,
                            sessionStatus: "idle",
                            derivedState: "idle",
                            turnCount: 2,
                            stepCount: 9,
                            elapsedMs: 42_600,
                            totalInputTokens: 38_400,
                            totalOutputTokens: 6_200,
                            weightedCostUnits: 14,
                            filesChanged: 3,
                            additions: 118,
                            deletions: 24,
                            finalResponsePreview: "Serialized outbound frames through an actor-backed AsyncStream FIFO queue; 64 concurrent burst frames verified in strict monotonic order with 0.4ms overhead."
                        ),
                        SessionRaceLaneRecord(
                            raceId: "race_showcase_blind_01",
                            laneId: "lane_b",
                            laneIndex: 1,
                            label: "Verifier · claude-sonnet-4-5",
                            blindAlias: "Lane B",
                            botId: "bot_qa",
                            botName: "Verifier",
                            nodeId: "node_linux_ci",
                            sessionId: "sess_qa_matrix",
                            provider: "claude-acp",
                            model: "claude-sonnet-4-5",
                            effort: "medium",
                            branchName: "race/fifo-lane-b",
                            status: .active,
                            createdAt: nowMs - 240_000,
                            sessionStatus: "running",
                            derivedState: "running",
                            turnCount: 1,
                            stepCount: 6,
                            elapsedMs: 31_200,
                            totalInputTokens: 29_100,
                            totalOutputTokens: 4_850,
                            weightedCostUnits: 9,
                            filesChanged: 2,
                            additions: 84,
                            deletions: 19,
                            latestStepPreview: "Running stress benchmark across 128 interleaved E2EE frames and checking disconnect drain semantics…"
                        ),
                    ]
                ),
            ]
            : []

        let showcaseDrainStatus: HubDrainStatus = (route == .hubMaintenance)
            ? HubDrainStatus(
                ok: true,
                draining: true,
                drained: false,
                reason: "Scheduled Hub maintenance",
                startedAt: nowMs - 90_000,
                autoUndrainAt: nowMs + 510_000,
                activeJobs: [
                    HubDrainActiveJob(
                        jobId: "job_drain_01",
                        runId: "run_drain_01",
                        sessionId: showcaseSessionId,
                        botId: "bot_architect",
                        nodeId: "node_mac_studio",
                        state: "running",
                        sessionTitle: "Calm Precision iOS Overhaul & E2EE Fixes"
                    ),
                ],
                queuedTurns: 2
            )
            : HubDrainStatus(
                ok: true,
                draining: false,
                drained: true,
                activeJobs: [],
                queuedTurns: 0
            )

        let showcaseLifecycleStatus = HubLifecycleStatusResponse(
            ok: true,
            profile: "home",
            currentVersion: "0.9.4",
            nodes: HubLifecycleNodesSummary(total: 3, online: 2, onlineIds: ["node_mac_studio", "node_linux_ci"]),
            operations: []
        )

        store.loadArenaAndGovernanceShowcaseFixtures(
            races: showcaseRaces,
            hubDrainStatus: showcaseDrainStatus,
            hubLifecycleStatus: showcaseLifecycleStatus
        )
    }
}
#endif
