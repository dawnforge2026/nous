import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ApprovalRecordSchema,
  ApprovalRequestSchema,
  AskDecisionInputSchema,
  assertProfilesPhysicallyIsolated,
  BinaryManifestSchema,
  BrowserActionNameSchema,
  BrowserActionParamsSchema,
  BrowserCloseTabParamsSchema,
  BrowserFocusTabParamsSchema,
  BrowserInputEventSchema,
  BrowserLeaseRequestSchema,
  BrowserListProfilesParamsSchema,
  BrowserListProfilesResultSchema,
  BrowserListTabsParamsSchema,
  BrowserListTabsResultSchema,
  BrowserNavigateActionSchema,
  BrowserNavigateParamsSchema,
  BrowserNetworkRequestSummarySchema,
  BrowserPauseLeaseParamsSchema,
  BrowserProfileMetaSchema,
  BrowserProfileMetaUpsertSchema,
  BrowserProfileSummarySchema,
  BrowserResumeLeaseParamsSchema,
  BrowserSsoProbeParamsSchema,
  BrowserSsoStatusSchema,
  BrowserStreamAckSchema,
  BrowserStreamClientControlSchema,
  BrowserStreamEventRpcSchema,
  BrowserStreamEventSchema,
  BrowserStreamFrameSchema,
  BrowserStreamInputRpcSchema,
  BrowserStreamModeSchema,
  BrowserStreamStartParamsSchema,
  BrowserStreamStopParamsSchema,
  BrowserStreamTabInfoSchema,
  BrowserTabInfoSchema,
  BrowserTabLeaseSchema,
  BrowserTabOwnerSchema,
  BrowserTakeoverCancelInputSchema,
  BrowserTakeoverCompleteInputSchema,
  BrowserTakeoverOriginSchema,
  BrowserTakeoverRecordSchema,
  BrowserTakeoverRequestInputSchema,
  BrowserTakeoverStatusSchema,
  buildDefaultProfileConfig,
  buildNousHubMcpServerName,
  CanonicalTurnEventSchema,
  classifyToolCategory,
  computeTokenQuadrant,
  CronJobSchema,
  DecisionAnswerInputSchema,
  DecisionRequestRecordSchema,
  DEFAULT_MCP_TOOL_GROUPS,
  HARD_L2_RULE_IDS,
  HubHealthResponseSchema,
  inspectApprovalRuleOverrides,
  InvariantGuardActionSchema,
  InvariantGuardMatchKindSchema,
  InvariantGuardRuleSchema,
  isNousHubMcpServerName,
  isReservedMcpServerName,
  isToolCallMutating,
  KnowledgeDiagnosticsResultSchema,
  MatchedInvariantGuardSchema,
  isHardL2Rule,
  isOptInMcpToolGroup,
  LifecycleManageToolInputSchema,
  SOFT_L2_RULE_IDS,
  LifecycleRestartRequestSchema,
  LifecycleStatusFileSchema,
  LifecycleUpgradeRequestSchema,
  MAX_ERROR_PARTIAL_TEXT_CHARS,
  MCP_TOOL_GROUPS,
  MCP_TOOL_GROUP_PRESETS,
  OPT_IN_MCP_TOOL_GROUPS,
  PendingLifecycleReportRecordSchema,
  resolveToolGroupsInput,
  ScheduleWakeupInputSchema,
  DelegationWakePolicySchema,
  DESKTOP_CUA_FLOW_SLUG_REGEX,
  DESKTOP_CUA_JSONRPC_ERROR_CODES,
  DESKTOP_CUA_PASSWORD_REDACTED,
  DesktopCuaA11yNodeSchema,
  DesktopCuaActionNameSchema,
  DesktopCuaActionParamsSchema,
  DesktopCuaActionResultSchema,
  DesktopCuaAppInfoSchema,
  DesktopCuaAppRuleSchema,
  DesktopCuaAppsParamsSchema,
  DesktopCuaAppsResultSchema,
  DesktopCuaCapabilitiesParamsSchema,
  DesktopCuaCapabilitiesSchema,
  DesktopCuaErrorCodeSchema,
  DesktopCuaFinalObserveSchema,
  DesktopCuaFlowAssertionSchema,
  DesktopCuaFlowCompileParamsSchema,
  DesktopCuaFlowHealParamsSchema,
  DesktopCuaFlowInputFieldSchema,
  DesktopCuaFlowLocatorSchema,
  DesktopCuaFlowRunParamsSchema,
  DesktopCuaFlowRunResultSchema,
  DesktopCuaFlowSchema,
  DesktopCuaFlowStepOpSchema,
  DesktopCuaFlowStepSchema,
  DesktopCuaFocusPolicySchema,
  DesktopCuaHelperErrorResponseSchema,
  DesktopCuaHelperRequestSchema,
  DesktopCuaHelperResponseSchema,
  DesktopCuaPermissionStateSchema,
  DesktopCuaPointSchema,
  DesktopCuaPolicySchema,
  DesktopCuaPreflightParamsSchema,
  DesktopCuaPreflightResultSchema,
  DesktopCuaProviderSchema,
  DesktopCuaRectSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaScreenshotResultSchema,
  DesktopCuaScriptParamsSchema,
  DesktopCuaScriptResultSchema,
  DesktopCuaSensitiveCategorySchema,
  DesktopCuaShutdownResultSchema,
  DesktopCuaSnapshotFilterSchema,
  DesktopCuaSnapshotParamsSchema,
  DesktopCuaSnapshotResultSchema,
  DesktopCuaStateSummarySchema,
  DesktopCuaTreeDiffSchema,
  DesktopCuaVerifiedAppIdentitySchema,
  DesktopCuaWindowInfoSchema,
  DesktopCuaWindowsParamsSchema,
  DesktopCuaWindowsResultSchema,
  DraftApprovalScopeSchema,
  ensureProfilesPhysicallyIsolated,
  EphemeralDeltaEventSchema,
  InboundEnvelopeSchema,
  InvariantEntrySchema,
  McpServerConfigSchema,
  NodeCapabilitiesSchema,
  NodeCapabilitiesUpdateParamsSchema,
  NodeDoctorSyncParamsSchema,
  NodeDoctorSyncResultSchema,
  NodeHeartbeatParamsSchema,
  NodeRecordSchema,
  NodeRegisterParamsSchema,
  normalizeDesktopCuaAppId,
  NousProfileConfigSchema,
  ObservatoryLatencyCategorySchema,
  ObservatoryOverviewSchema,
  ObservatoryRangeSchema,
  OutboundActionSchema,
  PlanEntryPrioritySchema,
  PlanEntrySchema,
  PlanEntryStatusSchema,
  PolicyConfigSchema,
  ProfileProviderConfigSchema,
  ProjectSessionCreateInputSchema,
  ProviderCapabilitiesSchema,
  RepoListFilesResultSchema,
  RepoReadFileResultSchema,
  RollbackRestoreSummarySchema,
  RollbackSessionRequestSchema,
  RollbackSessionResponseSchema,
  RollbackSkipReasonSchema,
  RolloverChainResponseSchema,
  RpcMethodSchemas,
  RunTurnParamsSchema,
  SessionContextModeSchema,
  SessionEdgeKindSchema,
  SessionPlanSnapshotSchema,
  SessionSummarySchema,
  SessionUpdateInputSchema,
  SkillDraftSchema,
  StepUsageEventSchema,
  TaskTraceResponseSchema,
  TokenQuadrantSchema,
  ToolCallEventSchema,
  ToolCategorySchema,
  ToolResultEventSchema,
  WORKSTREAM_BRIEF_MAX_BYTES,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  WORKSTREAM_DOC_MAX_BYTES,
  WorkstreamArchiveInputSchema,
  WorkstreamArchivePreviewSchema,
  WorkstreamCreateInputSchema,
  WorkstreamDocSchema,
  WorkstreamDocSlugSchema,
  WorkstreamDocSummarySchema,
  WorkstreamDocUpsertInputSchema,
  WorkstreamPhaseSchema,
  WorkstreamRecordSchema,
  WorkstreamSearchHitSchema,
  WorkstreamSessionCreateInputSchema,
  WorkstreamStatusSchema,
  WorkstreamSummarySchema,
  WorkstreamUpdateInputSchema,
  WorkstreamWorktreeHealthSchema,
  WorktreeLiveDiffResultSchema,
  WorktreeRecordSchema,
  WorktreeStatusParamsSchema,
  WorktreeStatusSchema,
} from "./index.js";

describe("@nous/protocol schemas", () => {
  it("validates node.register with reconnect activeRuns and cross-platform capabilities", () => {
    const parsed = NodeRegisterParamsSchema.parse({
      nodeId: "node-win-01",
      name: "Workstation Windows",
      platform: "win32",
      arch: "x64",
      capabilities: {
        acpProviders: ["agy-acp", "codex-acp", "claude-acp"],
        herdrCore: true,
        agentBrowser: true,
        osSandbox: "windows-alpha",
        cow: "none",
      },
      allowedRoots: ["C:\\work\\repos"],
      activeRuns: [
        { runId: "run-1", sessionId: "sess-1", generation: 2, lastEventSeq: 14 },
      ],
      challengeSignature: "ed25519_sig_base64",
    });

    expect(parsed.platform).toBe("win32");
    expect(parsed.activeRuns).toHaveLength(1);
    expect(parsed.capabilities.osSandbox).toBe("windows-alpha");
  });

  it("enforces honest provider capabilities and rejects missing fields", () => {
    const valid = ProviderCapabilitiesSchema.parse({
      supportsSteer: true,
      supportsEffort: true,
      supportsNativeResume: true,
      supportsToolInterception: true,
      supportsNativeRollback: false,
      supportsMcpOverAcp: true,
    });
    expect(valid.supportsNativeRollback).toBe(false);

    expect(() =>
      ProviderCapabilitiesSchema.parse({
        supportsSteer: true,
      }),
    ).toThrow();
  });

  it("validates L2 approval requests and default non-owner policy guard", () => {
    const policy = PolicyConfigSchema.parse({});
    expect(policy.nonOwnerMode).toBe("ignore");
    expect(policy.maxDelegationDepth).toBe(3);

    const req = ApprovalRequestSchema.parse({
      approvalId: "appr-1",
      sessionId: "sess-1",
      runId: "run-1",
      generation: 3,
      source: "hub_controlled_tool",
      level: "L2",
      toolName: "git.push",
      summary: "Push branch feature/auth to origin",
      commandPreview: "git push origin feature/auth",
      createdAt: Date.now(),
    });
    expect(req.source).toBe("hub_controlled_tool");
  });

  it("validates channel InboundEnvelope with artifact attachments and isOwner", () => {
    const env = InboundEnvelopeSchema.parse({
      channelId: "feishu",
      idempotencyKey: "om_123456",
      conversationKey: "oc_group_1",
      threadKey: "omt_99",
      sender: { id: "ou_owner", name: "Alice", isOwner: true },
      text: "Check this screenshot",
      attachments: [
        {
          kind: "image",
          artifactId: "art_001",
          mime: "image/png",
          filename: "bug.png",
        },
      ],
      timestamp: Date.now(),
    });
    expect(env.sender.isOwner).toBe(true);
    expect(env.attachments[0]?.artifactId).toBe("art_001");
  });

  it("validates canonical events and RPC method table", () => {
    const evt = CanonicalTurnEventSchema.parse({
      type: "checkpoint",
      turnIndex: 4,
      refName: "refs/agentos/checkpoints/sess-1/turn/4",
      commitOid: "eea093f897bee60f9cc17be7da0ce0b8f359a389",
    });
    expect(evt.type).toBe("checkpoint");

    const runTurn = RunTurnParamsSchema.parse({
      runId: "run-99",
      sessionId: "sess-1",
      generation: 1,
      provider: "codex-acp",
      model: "gpt-5-codex",
      cwd: "/workspace/repo",
      userPrompt: "Fix tests",
    });
    expect(runTurn.effort).toBe("medium");
    expect(runTurn.mcpServers).toEqual([]);
    expect(RpcMethodSchemas["browser.stream_ack"].parse({ sessionId: "s1", seq: 7 }).seq).toBe(7);
  });

  it("validates Phase 2 knowledge, skill_drafts, MCP-over-ACP, and cron schemas", () => {
    const inv = InvariantEntrySchema.parse({
      id: "inv-1",
      rule: "Never mutate .git/index during checkpoint capture",
      verifiedAt: "2026-12-22",
    });
    expect(inv.verifiedAt).toBe("2026-12-22");
    expect(() =>
      InvariantEntrySchema.parse({ id: "inv-bad", rule: "x", verifiedAt: "bad-date" }),
    ).toThrow();

    const draft = SkillDraftSchema.parse({
      id: "draft-1",
      kind: "skill",
      sourceSession: "sess-1",
      title: "git-racy-checkpoint-fix",
      contentMd: "---\nname: git-racy-checkpoint-fix\ndescription: Fix racy git\n---\nBody",
      status: "proposed",
      createdAt: Date.now(),
    });
    expect(draft.kind).toBe("skill");

    const mcp = McpServerConfigSchema.parse({
      type: "http",
      name: "nous-hub",
      url: "http://127.0.0.1:8787/mcp/v1/sessions/sess-1",
      headers: [{ name: "authorization", value: "Bearer session_token" }],
    });
    expect(mcp.type).toBe("http");

    const cron = CronJobSchema.parse({
      id: "cron-1",
      name: "nightly-compaction",
      cronExpr: "0 3 * * *",
      kind: "compaction",
      createdAt: Date.now(),
    });
    expect(cron.enabled).toBe(true);
  });

  it("enforces 100% physical isolation between work and home profiles and catches shared paths or ports", () => {
    const work = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-iso-test" });
    const home = buildDefaultProfileConfig("home", { baseDir: "/tmp/nous-iso-test" });

    expect(work.channels.enabled).toContain("feishu");
    expect(home.channels.enabled).toContain("telegram");
    expect(assertProfilesPhysicallyIsolated([work, home])).toEqual({ isolated: true, violations: [] });
    expect(() => ensureProfilesPhysicallyIsolated([work, home])).not.toThrow();

    // Tamper: share SQLite DB and Hub port -> MUST fail!
    const leakyHome = {
      ...home,
      hub: { ...home.hub, port: work.hub.port },
      paths: { ...home.paths, dbPath: work.paths.dbPath, credentialsFile: work.paths.credentialsFile },
    };
    const report = assertProfilesPhysicallyIsolated([work, leakyHome]);
    expect(report.isolated).toBe(false);
    expect(report.violations.some((v) => v.includes("shared Hub port"))).toBe(true);
    expect(report.violations.some((v) => v.includes("paths.dbPath"))).toBe(true);
    expect(report.violations.some((v) => v.includes("paths.credentialsFile"))).toBe(true);
    expect(() => ensureProfilesPhysicallyIsolated([work, leakyHome])).toThrow(/isolation violated/i);

    const parsedManifest = BinaryManifestSchema.parse({
      schemaVersion: 1,
      updatedAt: "2026-12-22T00:00:00Z",
      npmPackages: { "agent-browser": { version: "0.45.1", license: "Apache-2.0", role: "browser" } },
      standaloneBinaries: {
        "herdr-core": {
          version: "0.1.23",
          license: "Apache-2.0",
          role: "pty",
          targets: {
            "linux-x86_64": {
              url: "https://example.com/hc.tar.gz",
              sha256: "a".repeat(64),
            },
          },
        },
      },
    });
    expect(parsedManifest.standaloneBinaries["herdr-core"]?.version).toBe("0.1.23");
  });

  it("validates v0.7.0 workstream constants, enums, slugs, and UTF-8 byte limits", () => {
    expect(WORKSTREAM_BRIEF_MAX_BYTES).toBe(8 * 1024);
    expect(WORKSTREAM_DOC_MAX_BYTES).toBe(64 * 1024);
    expect(WORKSTREAM_CLOSURE_MAX_BYTES).toBe(8 * 1024);

    expect(WorkstreamStatusSchema.parse("active")).toBe("active");
    expect(WorkstreamStatusSchema.parse("archived")).toBe("archived");
    expect(() => WorkstreamStatusSchema.parse("closed")).toThrow();

    expect(SessionContextModeSchema.parse("standard")).toBe("standard");
    expect(SessionContextModeSchema.parse("minimal")).toBe("minimal");
    expect(() => SessionContextModeSchema.parse("full")).toThrow();

    expect(DelegationWakePolicySchema.parse("immediate")).toBe("immediate");
    expect(DelegationWakePolicySchema.parse("wait_all")).toBe("wait_all");
    expect(DelegationWakePolicySchema.parse("wait_all_or_error")).toBe("wait_all_or_error");
    expect(() => DelegationWakePolicySchema.parse("manual")).toThrow();

    expect(DraftApprovalScopeSchema.parse("bot")).toBe("bot");
    expect(DraftApprovalScopeSchema.parse("global")).toBe("global");
    expect(() => DraftApprovalScopeSchema.parse("workstream")).toThrow();

    expect(WorkstreamDocSlugSchema.parse("prd-v1")).toBe("prd-v1");
    expect(WorkstreamDocSlugSchema.parse("api_contract_2")).toBe("api_contract_2");
    expect(WorkstreamDocSlugSchema.parse("prd.md")).toBe("prd.md");
    expect(WorkstreamDocSlugSchema.parse("root-cause.md")).toBe("root-cause.md");
    expect(() => WorkstreamDocSlugSchema.parse("PRD")).toThrow();
    expect(() => WorkstreamDocSlugSchema.parse("-leading-dash")).toThrow();
    expect(() => WorkstreamDocSlugSchema.parse("../escape")).toThrow();
    expect(() => WorkstreamDocSlugSchema.parse("foo..bar.md")).toThrow();
    expect(() => WorkstreamDocSlugSchema.parse(".hidden.md")).toThrow();
    expect(() => WorkstreamDocSlugSchema.parse("trailing.")).toThrow();
    expect(() => WorkstreamDocSlugSchema.parse("a".repeat(65))).toThrow();

    // Multi-byte UTF-8 enforcement: 2730 CJK chars = 8190 bytes (<= 8192); 2731 CJK chars = 8193 bytes (> 8192)
    const okCjkBrief = "事".repeat(2730);
    const overCjkBrief = "事".repeat(2731);
    expect(WorkstreamCreateInputSchema.parse({ title: "Payment Rewrite", briefMd: okCjkBrief }).briefMd).toBe(
      okCjkBrief,
    );
    expect(() => WorkstreamCreateInputSchema.parse({ title: "Payment Rewrite", briefMd: overCjkBrief })).toThrow();
    expect(() => WorkstreamUpdateInputSchema.parse({ briefMd: overCjkBrief })).toThrow();

    const overDoc = "a".repeat(WORKSTREAM_DOC_MAX_BYTES + 1);
    expect(() =>
      WorkstreamDocUpsertInputSchema.parse({ slug: "prd", title: "PRD", contentMd: overDoc }),
    ).toThrow();

    const overClosure = "结".repeat(2731);
    expect(() => WorkstreamArchiveInputSchema.parse({ closureSummary: overClosure })).toThrow();
  });

  it("validates workstream records, docs, sessions, worktree health, archive preview, and search hits", () => {
    const now = Date.now();
    const record = WorkstreamRecordSchema.parse({
      id: "ws_01",
      title: "Checkout v2",
      status: "active",
      coordinatorBotId: null,
      briefMd: "# Goal\nShip checkout v2",
      closureSummary: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    });
    expect(record.tags).toEqual([]);
    expect(record.coordinatorBotId).toBeNull();

    const createMinimal = WorkstreamCreateInputSchema.parse({ title: "  Auth Migration  " });
    expect(createMinimal.title).toBe("Auth Migration");

    const updateClear = WorkstreamUpdateInputSchema.parse({
      coordinatorBotId: null,
      tags: ["auth", "backend"],
    });
    expect(updateClear.coordinatorBotId).toBeNull();
    expect(updateClear.tags).toEqual(["auth", "backend"]);

    const summary = WorkstreamDocSummarySchema.parse({
      id: "doc_1",
      workstreamId: "ws_01",
      slug: "api-contract",
      title: "API Contract",
      authorBotId: "bot_coord",
      byteSize: 512,
      updatedAt: now,
    });
    expect(summary.slug).toBe("api-contract");

    const fullDoc = WorkstreamDocSchema.parse({
      ...summary,
      contentMd: "## Endpoints\nGET /v2/checkout",
    });
    expect(fullDoc.contentMd).toContain("/v2/checkout");

    const upsert = WorkstreamDocUpsertInputSchema.parse({
      title: "Design Doc",
      contentMd: "# Design",
      authorBotId: null,
    });
    expect(upsert.slug).toBeUndefined();

    const wsSession = WorkstreamSessionCreateInputSchema.parse({
      botId: "bot_fe",
      title: "Independent Review",
      stageTag: "review",
      contextMode: "minimal",
      projectId: "proj_1",
      mode: "existing_worktree",
      worktreePath: "/workspace/.nous-worktrees/checkout",
      source: "web",
    });
    expect(wsSession.contextMode).toBe("minimal");
    expect(wsSession.mode).toBe("existing_worktree");

    const wtRecord = WorktreeRecordSchema.parse({
      id: "wt_1",
      nodeId: "node_1",
      projectId: "proj_1",
      workstreamId: "ws_01",
      repoPath: "/workspace/repo",
      worktreePath: "/workspace/.nous-worktrees/checkout",
      branch: "feat/checkout",
      baseRef: "main",
      cowStrategy: "reflink",
      status: "active",
      lastUsedAt: now,
      createdAt: now,
    });

    const health = WorkstreamWorktreeHealthSchema.parse({
      worktree: wtRecord,
      nodeOnline: true,
      status: {
        worktreePath: wtRecord.worktreePath,
        branch: wtRecord.branch,
        exists: true,
        headOid: "a".repeat(40),
        ahead: 0,
        behind: 0,
        aheadOfBase: 2,
        mergedIntoBase: false,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        clean: true,
        files: [],
      },
      safeToRemove: false,
      warning: "2 commits not merged into main",
    });
    expect(health.status?.aheadOfBase).toBe(2);
    expect(health.status?.mergedIntoBase).toBe(false);

    const archiveDefaults = WorkstreamArchiveInputSchema.parse({});
    expect(archiveDefaults.closeSessions).toBe(true);
    expect(archiveDefaults.cancelRunningSessions).toBe(false);
    expect(archiveDefaults.removeWorktreeIds).toBeUndefined();
    expect(archiveDefaults.forceWorktreeIds).toBeUndefined();

    const archiveCustom = WorkstreamArchiveInputSchema.parse({
      closureSummary: "Shipped PR #42",
      closeSessions: true,
      cancelRunningSessions: true,
      removeWorktreeIds: ["wt_1"],
      forceWorktreeIds: ["wt_1"],
    });
    expect(archiveCustom.removeWorktreeIds).toEqual(["wt_1"]);

    const preview = WorkstreamArchivePreviewSchema.parse({
      workstream: record,
      activeSessionCount: 2,
      runningSessionCount: 0,
      totalSessionCount: 3,
      worktrees: [health],
      suggestedClosureSummary: "## Checkout v2\n- 3 sessions",
    });
    expect(preview.worktrees).toHaveLength(1);

    const hit = WorkstreamSearchHitSchema.parse({
      workstreamId: "ws_01",
      title: "Checkout v2",
      status: "archived",
      briefMd: "# Goal",
      closureSummary: "Shipped PR #42",
      archivedAt: now,
      updatedAt: now,
    });
    expect(hit.status).toBe("archived");
  });

  it("keeps v0.6.1 common and RPC schemas backward compatible while supporting v0.7.0 extensions", () => {
    // ProjectSessionCreateInputSchema: v0.6.1 empty payload gets defaults; v0.7.0 adds workstream fields
    const legacyProjectSession = ProjectSessionCreateInputSchema.parse({});
    expect(legacyProjectSession.mode).toBe("new_worktree");
    expect(legacyProjectSession.contextMode).toBe("standard");

    const wsProjectSession = ProjectSessionCreateInputSchema.parse({
      mode: "existing_worktree",
      workstreamId: "ws_01",
      stageTag: "bugfix",
      contextMode: "minimal",
    });
    expect(wsProjectSession.workstreamId).toBe("ws_01");
    expect(wsProjectSession.stageTag).toBe("bugfix");
    expect(wsProjectSession.contextMode).toBe("minimal");

    // SessionUpdateInputSchema: v0.6.1 payload works; v0.7.0 adds nullable workstreamId/stageTag + contextMode
    expect(SessionUpdateInputSchema.parse({ archived: true, pinned: false })).toEqual({
      archived: true,
      pinned: false,
    });
    const wsUpdate = SessionUpdateInputSchema.parse({
      workstreamId: null,
      stageTag: null,
      contextMode: "minimal",
    });
    expect(wsUpdate.workstreamId).toBeNull();
    expect(wsUpdate.stageTag).toBeNull();
    expect(wsUpdate.contextMode).toBe("minimal");

    // WorktreeStatusSchema: v0.6.1 payload without new optional fields still passes
    const legacyStatus = WorktreeStatusSchema.parse({
      worktreePath: "/workspace/repo",
      branch: "main",
      ahead: 0,
      behind: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      clean: true,
      files: [],
    });
    expect(legacyStatus.exists).toBeUndefined();
    expect(legacyStatus.aheadOfBase).toBeUndefined();
    expect(legacyStatus.mergedIntoBase).toBeUndefined();

    // WorktreeStatusParamsSchema: v0.6.1 worktreePath-only call & v0.7.0 extended call
    expect(WorktreeStatusParamsSchema.parse({ worktreePath: "/workspace/wt" })).toEqual({
      worktreePath: "/workspace/wt",
    });
    expect(
      RpcMethodSchemas["worktree.status"].parse({
        worktreePath: "/workspace/wt",
        repoPath: "/workspace/repo",
        baseRef: "main",
      }),
    ).toEqual({
      worktreePath: "/workspace/wt",
      repoPath: "/workspace/repo",
      baseRef: "main",
    });
  });

  it("v0.7.1: supports 10M default & unlimited (0) tokenBudgetPerRoot, RunTurnParams.systemContextUpdate, and WorkstreamSearchHit.snippet", () => {
    // Default tokenBudgetPerRoot raised to 10_000_000; 0 disables budget cap; negative rejected
    const defaultPolicy = PolicyConfigSchema.parse({});
    expect(defaultPolicy.tokenBudgetPerRoot).toBe(10_000_000);
    expect(PolicyConfigSchema.parse({ tokenBudgetPerRoot: 0 }).tokenBudgetPerRoot).toBe(0);
    expect(PolicyConfigSchema.parse({ tokenBudgetPerRoot: 250_000 }).tokenBudgetPerRoot).toBe(250_000);
    expect(() => PolicyConfigSchema.parse({ tokenBudgetPerRoot: -1 })).toThrow();

    // RunTurnParamsSchema accepts optional systemContextUpdate while keeping legacy payloads valid
    const withUpdate = RunTurnParamsSchema.parse({
      runId: "run-100",
      sessionId: "sess-1",
      generation: 2,
      provider: "codex-acp",
      model: "gpt-5-codex",
      cwd: "/workspace/repo",
      nativeSessionRef: "native-ref-1",
      systemContextUpdate: "Workstream brief updated: align API response codes.",
      userPrompt: "Continue implementation",
    });
    expect(withUpdate.systemContextUpdate).toBe("Workstream brief updated: align API response codes.");

    const withoutUpdate = RpcMethodSchemas["session.run_turn"].parse({
      runId: "run-101",
      sessionId: "sess-1",
      generation: 2,
      provider: "codex-acp",
      model: "gpt-5-codex",
      cwd: "/workspace/repo",
      userPrompt: "Continue",
    });
    expect(withoutUpdate.systemContextUpdate).toBeUndefined();

    // WorkstreamSearchHitSchema keeps snippet optional for backward compatibility
    const now = Date.now();
    const hitWithSnippet = WorkstreamSearchHitSchema.parse({
      workstreamId: "ws_1",
      title: "Checkout v2",
      status: "active",
      briefMd: "# Brief",
      updatedAt: now,
      snippet: "Refactor <mark>Checkout</mark> flow",
    });
    expect(hitWithSnippet.snippet).toBe("Refactor <mark>Checkout</mark> flow");
  });

  it("v0.7.2: validates Plan Bar schemas, peakContextTokens usage, structured L2 approval fields, WorkstreamPhase, Node telemetry, mergeBaseOid, and repo file RPCs", () => {
    const now = Date.now();

    // 1. Plan Bar schemas & durable plan_update event
    expect(PlanEntryStatusSchema.parse("in_progress")).toBe("in_progress");
    expect(PlanEntryPrioritySchema.parse("high")).toBe("high");
    const entry = PlanEntrySchema.parse({ content: "Run full unit suite", status: "in_progress" });
    expect(entry.priority).toBe("medium");

    const snapshot = SessionPlanSnapshotSchema.parse({
      planId: "plan-1",
      entries: [entry, { content: "Verify CI", status: "pending", priority: "high", activeForm: "Verifying CI" }],
      markdown: "- [~] Run full unit suite\n- [ ] Verify CI",
      turnIndex: 2,
      updatedAt: now,
    });
    expect(snapshot.source).toBe("acp");
    expect(snapshot.entries).toHaveLength(2);
    expect(() =>
      SessionPlanSnapshotSchema.parse({
        entries: Array.from({ length: 65 }, (_, i) => ({ content: `Step ${i}`, status: "pending" })),
        turnIndex: 0,
        updatedAt: now,
      }),
    ).toThrow();

    const planEvent = CanonicalTurnEventSchema.parse({
      type: "plan_update",
      planId: "plan-1",
      entries: [entry],
      source: "tool",
    });
    expect(planEvent.type).toBe("plan_update");

    // 2. Usage peakContextTokens
    const usageEvt = CanonicalTurnEventSchema.parse({
      type: "usage",
      inputTokens: 1_050_000,
      cachedTokens: 980_000,
      outputTokens: 12_000,
      peakContextTokens: 86_400,
    });
    expect(usageEvt.type).toBe("usage");
    if (usageEvt.type === "usage") {
      expect(usageEvt.peakContextTokens).toBe(86_400);
    }

    // 3. Structured L2 approval trigger fields
    const apprReq = ApprovalRequestSchema.parse({
      approvalId: "appr-v072",
      sessionId: "sess-1",
      runId: "run-1",
      generation: 1,
      source: "acp_permission_request",
      level: "L2",
      toolName: "bash",
      summary: "Run destructive cleanup",
      commandPreview: "rm -rf /var/app/cache",
      matchedRule: "rm -rf",
      matchedSnippet: "rm -rf /var/app/cache",
      createdAt: now,
    });
    expect(apprReq.matchedRule).toBe("rm -rf");
    expect(apprReq.matchedSnippet).toBe("rm -rf /var/app/cache");

    const apprRec = ApprovalRecordSchema.parse({
      approvalId: "appr-v072",
      sessionId: "sess-1",
      botId: "bot-1",
      nodeId: "node-1",
      sessionTitle: "Cleanup task",
      toolName: "bash",
      summary: "Run destructive cleanup",
      matchedRule: "rm -rf",
      matchedSnippet: "rm -rf /var/app/cache",
      level: "L2",
      createdAt: now,
    });
    expect(apprRec.matchedRule).toBe("rm -rf");

    // 4. WorkstreamPhase, WorkstreamSummary, and WorkstreamSearchHit doc match metadata
    expect(WorkstreamPhaseSchema.parse("planning")).toBe("planning");
    expect(WorkstreamPhaseSchema.parse("verifying")).toBe("verifying");
    expect(WorkstreamPhaseSchema.parse("ready_to_archive")).toBe("ready_to_archive");
    expect(() => WorkstreamPhaseSchema.parse("done")).toThrow();

    const wsRec = WorkstreamRecordSchema.parse({
      id: "ws_v072",
      title: "Dual-Layer Taskbar",
      status: "active",
      briefMd: "# Brief",
      createdAt: now,
      updatedAt: now,
    });
    expect(wsRec.phase).toBe("in_progress");

    const wsSummary = WorkstreamSummarySchema.parse({
      ...wsRec,
      phase: "verifying",
      activeSessionCount: 2,
      totalSessionCount: 4,
      activeWorktreeCount: 1,
      docCount: 3,
    });
    expect(wsSummary.phase).toBe("verifying");
    expect(wsSummary.docCount).toBe(3);

    expect(WorkstreamCreateInputSchema.parse({ title: "New Feat", phase: "planning" }).phase).toBe("planning");
    expect(WorkstreamUpdateInputSchema.parse({ phase: "ready_to_archive" }).phase).toBe("ready_to_archive");

    const docHit = WorkstreamSearchHitSchema.parse({
      workstreamId: "ws_v072",
      title: "Dual-Layer Taskbar",
      status: "active",
      phase: "in_progress",
      briefMd: "# Brief",
      updatedAt: now,
      snippet: "Updated <mark>contract</mark> endpoint",
      matchSource: "doc",
      matchDocSlug: "api-contract",
      matchDocTitle: "API Contract",
    });
    expect(docHit.matchSource).toBe("doc");
    expect(docHit.matchDocSlug).toBe("api-contract");

    // 5. Node telemetry & SessionSummary (rolledOverTo, latestPlan)
    const reg = NodeRegisterParamsSchema.parse({
      nodeId: "node-1",
      name: "Workstation",
      platform: "linux",
      arch: "x64",
      capabilities: {},
      challengeSignature: "sig",
      agentVersion: "0.7.2",
    });
    expect(reg.agentVersion).toBe("0.7.2");

    const hb = NodeHeartbeatParamsSchema.parse({
      nodeId: "node-1",
      timestamp: now,
      cpuLoadPct: 37.5,
      memoryUsedMb: 4096,
      agentVersion: "0.7.2",
    });
    expect(hb.agentVersion).toBe("0.7.2");

    const nodeRec = NodeRecordSchema.parse({
      id: "node-1",
      name: "Workstation",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      status: "online",
      capabilities: {},
      lastHeartbeat: now,
      cpuLoadPct: 37.5,
      memoryUsedMb: 4096,
      agentVersion: "0.7.2",
    });
    expect(nodeRec.cpuLoadPct).toBe(37.5);

    const sessRec = SessionSummarySchema.parse({
      id: "sess_1",
      botId: "bot_1",
      nodeId: "node-1",
      parentSessionId: null,
      rootSessionId: "sess_1",
      delegationDepth: 0,
      entityKey: null,
      title: "Demo",
      source: "web",
      projectId: null,
      workstreamId: "ws_v072",
      stageTag: null,
      contextMode: "standard",
      worktreeId: null,
      worktreePath: null,
      branchName: null,
      provider: "codex-acp",
      model: "gpt-5-codex",
      effort: "medium",
      contextWindowTokens: 200_000,
      lastTurnInputTokens: 120_000,
      lastTurnContextTokens: 45_000,
      nativeSessionRef: null,
      generation: 1,
      status: "closed",
      turnCount: 3,
      stepCount: 5,
      totalInputTokens: 120_000,
      totalCachedTokens: 80_000,
      totalOutputTokens: 5_000,
      continuityBrief: "Summary",
      rolledOverTo: "sess_2",
      latestPlan: snapshot,
      archived: false,
      pinned: false,
      firstUserPreview: "Hello",
      lastMessagePreview: "World",
      createdAt: now,
      updatedAt: now,
    });
    expect(sessRec.rolledOverTo).toBe("sess_2");
    expect(sessRec.latestPlan?.entries).toHaveLength(2);

    // 6. WorktreeLiveDiffResult.mergeBaseOid & repo.list_files / repo.read_file RPCs
    const liveDiff = WorktreeLiveDiffResultSchema.parse({
      diff: "diff --git a/x.ts b/x.ts",
      mode: "vs_base",
      baseRef: "main",
      mergeBaseOid: "abcdef1234567890",
    });
    expect(liveDiff.mergeBaseOid).toBe("abcdef1234567890");

    const listParams = RpcMethodSchemas["repo.list_files"].parse({ repoRoot: "/workspace/repo" });
    expect(listParams.relPath).toBe("");
    const readParams = RpcMethodSchemas["repo.read_file"].parse({
      repoRoot: "/workspace/repo",
      relPath: "src/index.ts",
      maxBytes: 65_536,
    });
    expect(readParams.relPath).toBe("src/index.ts");

    const listRes = RepoListFilesResultSchema.parse({
      relPath: "src",
      entries: [{ name: "index.ts", path: "src/index.ts", kind: "file", size: 512 }],
      truncated: false,
    });
    expect(listRes.entries[0]?.kind).toBe("file");

    const readRes = RepoReadFileResultSchema.parse({
      path: "src/index.ts",
      size: 12,
      binary: false,
      truncated: false,
      content: "export {};\n",
    });
    expect(readRes.binary).toBe(false);

    // 7. Observatory filters & node telemetry
    const obs = ObservatoryOverviewSchema.parse({
      generatedAt: now,
      filters: { rangeHours: 168, botId: "bot_1" },
      tokens: { totalInput: 100, totalCached: 50, totalOutput: 20, cacheHitRatio: 0.5 },
      sessions: { total: 1, byStatus: { idle: 1 } },
      jobs: { total: 1, byState: { succeeded: 1 } },
      drafts: { proposed: 0, applied: 0, rejected: 0 },
      toolStats: [{ toolName: "File", category: "File", calls: 3, errors: 0, avgDurationMs: 12, maxDurationMs: 25 }],
      nodes: [
        {
          id: "node-1",
          name: "Workstation",
          platform: "linux",
          arch: "x64",
          status: "online",
          lastHeartbeat: now,
          capabilities: {},
          cpuLoadPct: 22.4,
          memoryUsedMb: 2048,
          agentVersion: "0.7.2",
        },
      ],
    });
    expect(obs.filters?.rangeHours).toBe(168);
    expect(obs.nodes[0]?.agentVersion).toBe("0.7.2");
    expect(obs.dailyUsage).toEqual([]);
    expect(obs.byBot).toEqual([]);
    expect(obs.recentRuns).toEqual([]);
    expect(obs.toolLatencyByCategory).toEqual([]);
  });

  it("validates v0.7.2b delegation trace, rollover chain, step_usage, tool category classifier, and Observatory extensions", () => {
    const now = Date.now();

    // 1. Edge kinds, tool categories, latency categories, and range enum
    expect(SessionEdgeKindSchema.options).toEqual(["root", "delegation", "rollover", "fork", "sidechat"]);
    expect(ToolCategorySchema.options).toEqual([
      "shell",
      "file_read",
      "file_edit",
      "mcp",
      "delegate",
      "subagent",
      "browser",
      "computer",
      "mobile",
      "other",
    ]);
    expect(ObservatoryLatencyCategorySchema.options).toEqual([
      "shell",
      "file_read",
      "file_edit",
      "mcp",
      "delegate",
      "subagent",
      "browser",
      "computer",
      "mobile",
      "approval_wait",
      "other",
    ]);
    expect(ObservatoryRangeSchema.options).toEqual(["today", "24h", "7d", "30d", "all"]);

    // 2. Pure generic protocol tool classifier
    expect(classifyToolCategory("bash -lc 'pnpm test\ngit status'")).toBe("shell");
    expect(classifyToolCategory("Terminal: cargo test")).toBe("shell");
    expect(classifyToolCategory("git_diff")).toBe("shell");
    expect(classifyToolCategory("read_file")).toBe("file_read");
    expect(classifyToolCategory("grep_search")).toBe("file_read");
    expect(classifyToolCategory("src/components/App.tsx")).toBe("file_read");
    expect(classifyToolCategory("replace_file_content")).toBe("file_edit");
    expect(classifyToolCategory("write_to_file")).toBe("file_edit");
    expect(classifyToolCategory("mcp__nous-hub__nous_bot_delegate")).toBe("delegate");
    expect(classifyToolCategory("nous_bot_delegate_batch")).toBe("delegate");
    expect(classifyToolCategory("mcp__nous-hub__nous_browser_action")).toBe("browser");
    expect(classifyToolCategory("nous_browser_open")).toBe("browser");
    expect(classifyToolCategory("nous_computer_click")).toBe("computer");
    expect(classifyToolCategory("mcp__nous-hub__nous_computer_screenshot")).toBe("computer");
    expect(classifyToolCategory("computer.snapshot")).toBe("computer");
    expect(classifyToolCategory("mcp__nous-hub__nous_workstream_update")).toBe("mcp");
    expect(classifyToolCategory("nous_knowledge_search")).toBe("mcp");
    expect(classifyToolCategory("mcp__docs__computer_vision")).toBe("mcp");
    expect(classifyToolCategory("custom_metric_probe")).toBe("other");
    expect(classifyToolCategory("")).toBe("other");
    // Plan / checklist update tools MUST NOT be misclassified as `shell` or `file_edit`
    expect(classifyToolCategory("Run update_steps")).not.toBe("shell");
    expect(classifyToolCategory("Run update_steps")).toBe("other");
    expect(classifyToolCategory("update_steps")).toBe("other");
    expect(classifyToolCategory("todo_write")).toBe("other");
    expect(classifyToolCategory("update_plan")).toBe("other");
    expect(classifyToolCategory("Run pnpm test")).toBe("shell");

    // 3. TokenQuadrant & weighted cost computation (including legacy cached > input normalization)
    const q = computeTokenQuadrant({
      inputTokens: 1_000_000,
      cachedTokens: 900_000,
      outputTokens: 20_000,
    });
    expect(TokenQuadrantSchema.parse(q)).toEqual({
      grossInput: 1_000_000,
      cachedInput: 900_000,
      uncachedInput: 100_000,
      output: 20_000,
      weightedCostUnits: 270_000, // 100k*1.0 + 900k*0.1 + 20k*4.0
    });
    const legacyQ = computeTokenQuadrant({
      inputTokens: 10_000,
      cachedTokens: 40_000,
      outputTokens: 500,
    });
    expect(legacyQ.grossInput).toBe(50_000);
    expect(legacyQ.uncachedInput).toBe(10_000);

    // 4. StepUsageEventSchema (ephemeral + canonical) and extended ToolCall/ToolResult schemas
    const stepEvt = StepUsageEventSchema.parse({
      type: "step_usage",
      inputTokens: 25_000,
      cachedTokens: 20_000,
      uncachedInputTokens: 5_000,
      outputTokens: 800,
      currentContextTokens: 25_800,
      turnIndex: 2,
      stepIndex: 4,
    });
    expect(EphemeralDeltaEventSchema.parse(stepEvt).type).toBe("step_usage");
    expect(CanonicalTurnEventSchema.parse(stepEvt).type).toBe("step_usage");

    const toolStart = ToolCallEventSchema.parse({
      type: "tool_start",
      callId: "call_del_1",
      name: "mcp__nous-hub__nous_bot_delegate",
      input: { targetBot: "worker-a" },
      toolCategory: "delegate",
      delegatedSessionId: "sess_child_1",
      batchId: "batch_1",
    });
    expect(CanonicalTurnEventSchema.parse(toolStart).type).toBe("tool_start");

    const toolEnd = ToolResultEventSchema.parse({
      type: "tool_end",
      callId: "call_del_1",
      output: "Delegated",
      isError: false,
      durationMs: 320,
      toolCategory: "delegate",
      delegatedSessionId: "sess_child_1",
      batchId: "batch_1",
    });
    expect(CanonicalTurnEventSchema.parse(toolEnd).type).toBe("tool_end");

    // 5. SessionRecordSchema edgeKind / logicalLaneId / peakContextTokens
    const sess = SessionSummarySchema.parse({
      id: "sess_gen2",
      botId: "bot_coord",
      nodeId: "node-primary",
      parentSessionId: "sess_gen1",
      rootSessionId: "sess_gen1",
      edgeKind: "rollover",
      logicalLaneId: "sess_gen1",
      delegationDepth: 0,
      entityKey: null,
      title: "Feature rollout",
      source: "web",
      projectId: null,
      workstreamId: "ws_1",
      stageTag: null,
      contextMode: "standard",
      worktreeId: null,
      worktreePath: null,
      branchName: null,
      provider: "gemini-acp",
      model: "gemini-2.5-pro",
      effort: "medium",
      contextWindowTokens: 1_000_000,
      lastTurnInputTokens: 200_000,
      lastTurnContextTokens: 80_000,
      peakContextTokens: 80_000,
      nativeSessionRef: null,
      generation: 1,
      status: "idle",
      turnCount: 2,
      stepCount: 8,
      totalInputTokens: 200_000,
      totalCachedTokens: 150_000,
      totalOutputTokens: 4_000,
      continuityBrief: "## 当前目标\nContinue",
      rolledOverTo: null,
      archived: false,
      pinned: false,
      firstUserPreview: null,
      lastMessagePreview: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(sess.edgeKind).toBe("rollover");
    expect(sess.logicalLaneId).toBe("sess_gen1");
    expect(sess.peakContextTokens).toBe(80_000);

    // 6. TaskTraceResponseSchema & RolloverChainResponseSchema
    const trace = TaskTraceResponseSchema.parse({
      rootSessionId: "sess_root",
      workstreamId: "ws_1",
      generatedAt: now,
      summary: {
        botCount: 2,
        sessionCount: 3,
        delegationCount: 2,
        rolloverCount: 1,
        stepCount: 14,
        llmMs: 12_000,
        toolMs: 8_000,
        approvalWaitMs: 35_000,
        tokens: q,
      },
      bots: [
        {
          botId: "bot_coord",
          name: "coordinator",
          slug: "coordinator",
          nodeId: "node-primary",
          nodeName: "Primary Node",
          status: "idle",
          sessionCount: 2,
          rolloverCount: 1,
          stepCount: 10,
          llmMs: 8_000,
          toolMs: 5_000,
          approvalWaitMs: 0,
          peakContextTokens: 80_000,
          contextWindowTokens: 272_000,
          tokens: q,
          sessions: [
            {
              sessionId: "sess_root",
              botId: "bot_coord",
              nodeId: "node-primary",
              parentSessionId: null,
              rootSessionId: "sess_root",
              logicalLaneId: "sess_root",
              edgeKind: "root",
              generationIndex: 1,
              title: "Root task",
              status: "closed",
              provider: "codex-acp",
              model: "gpt-5.4",
              turnCount: 3,
              stepCount: 10,
              peakContextTokens: 220_000,
              contextWindowTokens: 272_000,
              rolledOverTo: "sess_root_g2",
              rolloverReason: "Context window ratio 80.9% >= 80%",
              continuityBrief: "## 当前目标\nShip feature",
              tokens: q,
              llmMs: 8_000,
              toolMs: 5_000,
              approvalWaitMs: 0,
              createdAt: now - 60_000,
              updatedAt: now - 30_000,
              closedAt: now - 30_000,
            },
          ],
        },
      ],
      edges: [
        {
          fromBotId: "bot_coord",
          toBotId: "bot_worker",
          kind: "delegation",
          roundCount: 2,
          reportCount: 2,
          rounds: [
            {
              roundIndex: 1,
              sessionId: "sess_child_1",
              fromSessionId: "sess_root",
              title: "Initial build",
              isContinuation: false,
              createdAt: now - 50_000,
              status: "idle",
            },
            {
              roundIndex: 2,
              sessionId: "sess_child_1",
              fromSessionId: "sess_root",
              title: "Follow-up fix",
              isContinuation: true,
              createdAt: now - 20_000,
              status: "idle",
            },
          ],
        },
      ],
      anomalies: [
        {
          code: "L2_APPROVAL_WAIT",
          sessionId: "sess_child_1",
          botId: "bot_worker",
          waitMs: 35_000,
        },
      ],
    });
    expect(trace.edges[0]?.rounds[1]?.isContinuation).toBe(true);
    expect(trace.anomalies[0]?.code).toBe("L2_APPROVAL_WAIT");

    const chain = RolloverChainResponseSchema.parse({
      logicalLaneId: "sess_root",
      currentSessionId: "sess_root",
      latestSessionId: "sess_root_g2",
      rolloverCount: 1,
      generations: [
        {
          generationIndex: 1,
          sessionId: "sess_root",
          botId: "bot_coord",
          nodeId: "node-primary",
          edgeKind: "root",
          title: "Root task",
          status: "closed",
          provider: "codex-acp",
          model: "gpt-5.4",
          turnCount: 3,
          stepCount: 10,
          tokens: q,
          peakContextTokens: 220_000,
          contextWindowTokens: 272_000,
          rolledOverTo: "sess_root_g2",
          rolloverReason: "Context window ratio 80.9% >= 80%",
          continuityBrief: "## 当前目标\nShip feature",
          createdAt: now - 60_000,
          updatedAt: now - 30_000,
          closedAt: now - 30_000,
        },
      ],
    });
    expect(chain.rolloverCount).toBe(1);

    // 7. Extended ObservatoryOverviewSchema with range, dailyUsage, byBot, recentRuns, toolLatencyByCategory
    const fullObs = ObservatoryOverviewSchema.parse({
      generatedAt: now,
      filters: { range: "7d", rangeHours: 168 },
      tokens: {
        totalInput: 1_000_000,
        totalCached: 900_000,
        totalOutput: 20_000,
        cacheHitRatio: 0.9,
        uncachedInput: 100_000,
        weightedCostUnits: 270_000,
      },
      sessions: { total: 3, byStatus: { idle: 2, closed: 1 } },
      jobs: { total: 4, byState: { succeeded: 4 } },
      drafts: { proposed: 0, applied: 0, rejected: 0 },
      toolStats: [],
      nodes: [],
      dailyUsage: [
        {
          date: "2026-12-24",
          uncachedInput: 100_000,
          cachedInput: 900_000,
          output: 20_000,
          grossInput: 1_000_000,
          steps: 14,
          sessions: 3,
        },
      ],
      byBot: [
        {
          botId: "bot_coord",
          name: "coordinator",
          slug: "coordinator",
          sessionCount: 2,
          uncachedInput: 60_000,
          cachedInput: 540_000,
          output: 12_000,
          grossInput: 600_000,
          cacheHitRatio: 0.9,
          weightedCostUnits: 162_000,
        },
      ],
      recentRuns: [
        {
          rootSessionId: "sess_root",
          latestSessionId: "sess_root_g2",
          title: "Root task",
          status: "idle",
          bots: [
            { botId: "bot_coord", name: "coordinator" },
            { botId: "bot_worker", name: "worker" },
          ],
          sessionCount: 3,
          delegationCount: 1,
          rolloverCount: 1,
          stepCount: 14,
          uncachedInput: 100_000,
          cachedInput: 900_000,
          output: 20_000,
          cacheHitRatio: 0.9,
          hasDelegation: true,
          hasRollover: true,
          isAbnormal: false,
          startedAt: now - 60_000,
          updatedAt: now,
        },
      ],
      toolLatencyByCategory: [
        { category: "shell", calls: 10, p50Ms: 120, p95Ms: 850, avgMs: 240, errorRate: 0.1 },
        { category: "approval_wait", calls: 1, p50Ms: 35_000, p95Ms: 35_000, avgMs: 35_000, errorRate: 0 },
      ],
    });
    expect(fullObs.filters?.range).toBe("7d");
    expect(fullObs.toolLatencyByCategory[1]?.category).toBe("approval_wait");
  });

  it("v0.7.2 pre-merge polish: enforces PlanEntry/PlanSnapshot/PlanUpdate length caps and NodeRecord.offlineDismissedAt", () => {
    const now = Date.now();

    // Exact max boundary values succeed
    const maxEntry = PlanEntrySchema.parse({
      content: "c".repeat(512),
      status: "in_progress",
      activeForm: "a".repeat(256),
    });
    expect(maxEntry.content).toHaveLength(512);
    expect(maxEntry.activeForm).toHaveLength(256);

    const maxSnap = SessionPlanSnapshotSchema.parse({
      planId: "p".repeat(128),
      entries: [maxEntry],
      turnIndex: 0,
      updatedAt: now,
    });
    expect(maxSnap.planId).toHaveLength(128);

    const maxEvt = CanonicalTurnEventSchema.parse({
      type: "plan_update",
      planId: "p".repeat(128),
      entries: [maxEntry],
    });
    expect(maxEvt.type).toBe("plan_update");

    // Exceeding bounds fails cleanly
    expect(() => PlanEntrySchema.parse({ content: "c".repeat(513), status: "pending" })).toThrow();
    expect(() =>
      PlanEntrySchema.parse({ content: "ok", status: "pending", activeForm: "a".repeat(257) }),
    ).toThrow();
    expect(() =>
      SessionPlanSnapshotSchema.parse({
        planId: "p".repeat(129),
        entries: [{ content: "ok", status: "pending" }],
        turnIndex: 0,
        updatedAt: now,
      }),
    ).toThrow();
    expect(() =>
      CanonicalTurnEventSchema.parse({
        type: "plan_update",
        planId: "p".repeat(129),
        entries: [{ content: "ok", status: "pending" }],
      }),
    ).toThrow();

    // NodeRecordSchema.offlineDismissedAt accepts positive int, null, or omitted
    const dismissedNode = NodeRecordSchema.parse({
      id: "node-offline-1",
      name: "Backup Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
      status: "offline",
      capabilities: {},
      lastHeartbeat: now - 60_000,
      offlineDismissedAt: now,
    });
    expect(dismissedNode.offlineDismissedAt).toBe(now);

    const nullDismissedNode = NodeRecordSchema.parse({
      id: "node-online-1",
      name: "Primary Node",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk",
      status: "online",
      capabilities: {},
      lastHeartbeat: now,
      offlineDismissedAt: null,
    });
    expect(nullDismissedNode.offlineDismissedAt).toBeNull();
  });

  it("v0.7.3 PR-1: validates rollback schemas, NodeCapabilities diagnostics, 23 browser actions, leases, profiles/tabs/network summaries, and RPC bindings", () => {
    const now = Date.now();

    // 1. Rollback schemas
    expect(RollbackSkipReasonSchema.options).toEqual([
      "no_worktree",
      "chat_only",
      "no_checkpoint_for_turn",
    ]);
    expect(() => RollbackSkipReasonSchema.parse("unknown_reason")).toThrow();

    const rbReq = RollbackSessionRequestSchema.parse({
      targetTurnIndex: 0,
      refName: "  HEAD  ",
      worktreePath: "  /workspace/repo  ",
      chatOnly: true,
      supportsNativeRollback: false,
    });
    expect(rbReq).toEqual({
      targetTurnIndex: 0,
      refName: "HEAD",
      worktreePath: "/workspace/repo",
      chatOnly: true,
      supportsNativeRollback: false,
    });
    expect(RollbackSessionRequestSchema.parse({ targetTurnIndex: 2 }).chatOnly).toBeUndefined();
    expect(() => RollbackSessionRequestSchema.parse({ targetTurnIndex: -1 })).toThrow();
    expect(() => RollbackSessionRequestSchema.parse({ targetTurnIndex: 1.5 })).toThrow();
    expect(() => RollbackSessionRequestSchema.parse({ targetTurnIndex: 1, refName: "   " })).toThrow();
    expect(() => RollbackSessionRequestSchema.parse({ targetTurnIndex: 1, worktreePath: "" })).toThrow();

    const skippedSummary = RollbackRestoreSummarySchema.parse({
      skipped: true,
      reason: "no_worktree",
      restoredFiles: 0,
    });
    expect(skippedSummary.reason).toBe("no_worktree");

    const fullRestoreSummary = RollbackRestoreSummarySchema.parse({
      skipped: false,
      restoredFiles: 4,
      removedExtraFiles: ["tmp.txt"],
      prunedCheckpoints: 2,
    });
    expect(fullRestoreSummary.prunedCheckpoints).toBe(2);
    expect(() => RollbackRestoreSummarySchema.parse({ restoredFiles: -1 })).toThrow();
    expect(() => RollbackRestoreSummarySchema.parse({ prunedCheckpoints: -1 })).toThrow();

    const rbRes = RollbackSessionResponseSchema.parse({
      ok: true,
      restored: skippedSummary,
      rollback: {
        id: "sess_rb_1",
        botId: "bot_1",
        nodeId: "node_1",
        parentSessionId: null,
        rootSessionId: "sess_rb_1",
        delegationDepth: 0,
        entityKey: null,
        title: "Chat-only rollback",
        source: "web",
        projectId: null,
        workstreamId: null,
        stageTag: null,
        contextMode: "standard",
        worktreeId: null,
        worktreePath: null,
        branchName: null,
        provider: "codex-acp",
        model: "gpt-5.4",
        effort: "medium",
        contextWindowTokens: 200_000,
        lastTurnInputTokens: 0,
        nativeSessionRef: null,
        generation: 2,
        status: "idle",
        turnCount: 0,
        stepCount: 0,
        totalInputTokens: 0,
        totalCachedTokens: 0,
        totalOutputTokens: 0,
        continuityBrief: null,
        archived: false,
        pinned: false,
        firstUserPreview: null,
        lastMessagePreview: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    expect(rbRes.ok).toBe(true);
    expect(rbRes.rollback.generation).toBe(2);

    // 2. NodeCapabilities diagnostic fields (backward compatible)
    const legacyCaps = NodeCapabilitiesSchema.parse({});
    expect(legacyCaps.chromiumAvailable).toBeUndefined();
    expect(legacyCaps.agentBrowserVersion).toBeUndefined();

    const richCaps = NodeCapabilitiesSchema.parse({
      agentBrowser: true,
      chromiumAvailable: true,
      agentBrowserVersion: "0.45.1",
    });
    expect(richCaps.chromiumAvailable).toBe(true);
    expect(richCaps.agentBrowserVersion).toBe("0.45.1");

    // 3. All 25 BrowserActionNameSchema actions & typed BrowserActionParamsSchema fields
    expect(BrowserActionNameSchema.options).toHaveLength(25);
    expect(BrowserActionNameSchema.options).toEqual([
      "open",
      "back",
      "forward",
      "reload",
      "get_url",
      "snapshot",
      "get_text",
      "screenshot",
      "errors",
      "console",
      "network",
      "click",
      "dblclick",
      "hover",
      "fill",
      "insert_text",
      "press",
      "select",
      "scroll",
      "upload",
      "wait",
      "frame",
      "dialog",
      "script",
      "extract",
    ]);

    for (const action of BrowserActionNameSchema.options) {
      const minimal = BrowserActionParamsSchema.parse({ leaseId: "lease_1", action });
      expect(minimal.observe).toBe(true);
      expect(minimal.delta).toBe(false);
    }

    const scrollParams = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "scroll",
      direction: "down",
      amount: 600,
      selector: "div.feed",
    });
    expect(scrollParams.amount).toBe(600);
    expect(() =>
      BrowserActionParamsSchema.parse({ leaseId: "lease_1", action: "scroll", amount: 0 }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({ leaseId: "lease_1", action: "scroll", amount: 20_001 }),
    ).toThrow();

    const selectParams = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "select",
      target: "#country",
      value: "Japan",
      by: "label",
    });
    expect(selectParams.by).toBe("label");

    const uploadParams = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "upload",
      target: "#file-input",
      files: ["/workspace/report.pdf"],
    });
    expect(uploadParams.files).toEqual(["/workspace/report.pdf"]);
    expect(() =>
      BrowserActionParamsSchema.parse({ leaseId: "lease_1", action: "upload", files: [] }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({ leaseId: "lease_1", action: "upload", files: [""] }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "upload",
        files: Array.from({ length: 11 }, (_, i) => `/workspace/f${i}.txt`),
      }),
    ).toThrow();

    const waitParams = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "wait",
      waitMode: "selector",
      target: "#ready",
      waitState: "visible",
      timeoutMs: 15_000,
    });
    expect(waitParams.timeoutMs).toBe(15_000);
    expect(
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "wait",
        waitMode: "load",
        loadState: "networkidle",
      }).loadState,
    ).toBe("networkidle");
    // Arbitrary JS waitMode ("fn") is strictly disallowed in protocol
    expect(() =>
      BrowserActionParamsSchema.parse({ leaseId: "lease_1", action: "wait", waitMode: "fn" }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({ leaseId: "lease_1", action: "wait", timeoutMs: 0 }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({ leaseId: "lease_1", action: "wait", timeoutMs: 30_001 }),
    ).toThrow();

    const netParams = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "network",
      filter: "/api/",
      limit: 50,
      clear: false,
    });
    expect(netParams.limit).toBe(50);
    expect(() =>
      BrowserActionParamsSchema.parse({ leaseId: "lease_1", action: "network", limit: 51 }),
    ).toThrow();

    const shotParams = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "screenshot",
      fullPage: true,
      annotate: true,
    });
    expect(shotParams.fullPage).toBe(true);
    expect(shotParams.annotate).toBe(true);

    const dialogParams = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "dialog",
      dialogAction: "accept",
      value: "confirmed",
    });
    expect(dialogParams.dialogAction).toBe("accept");

    // 4. Lease request ephemeral flag + TabLease extensions
    expect(
      BrowserLeaseRequestSchema.parse({ profileId: "default", sessionId: "sess_1" }).ephemeral,
    ).toBeUndefined();
    expect(
      BrowserLeaseRequestSchema.parse({
        profileId: "default",
        sessionId: "sess_1",
        allowedDomains: ["example.com"],
        ephemeral: true,
      }).ephemeral,
    ).toBe(true);

    expect(BrowserTabOwnerSchema.options).toEqual(["bot", "human", "unmanaged"]);
    const lease = BrowserTabLeaseSchema.parse({
      leaseId: "lease_1",
      profileId: "work-sso",
      sessionId: "sess_1",
      tabIndex: 0,
      url: "https://example.com",
      createdAt: now,
      targetId: "4C75D3652EFA123E456DD42250474585",
      lastUsedAt: now,
      owner: "bot",
    });
    expect(lease.targetId).toBe("4C75D3652EFA123E456DD42250474585");
    expect(lease.owner).toBe("bot");
    expect(() => BrowserTabLeaseSchema.parse({ ...lease, owner: "admin" })).toThrow();

    // 5. Network summary strips sensitive headers/body fields on parse
    const netSummary = BrowserNetworkRequestSummarySchema.parse({
      id: "22728.2",
      method: "GET",
      url: "https://example.com/api/data",
      status: 200,
      resourceType: "Fetch",
      durationMs: 42,
      failed: false,
      headers: { Cookie: "secret=1", Authorization: "Bearer secret" },
      responseHeaders: { "Set-Cookie": "sid=xyz" },
      postData: "password=123",
    });
    expect(netSummary).toEqual({
      id: "22728.2",
      method: "GET",
      url: "https://example.com/api/data",
      status: 200,
      resourceType: "Fetch",
      durationMs: 42,
      failed: false,
    });
    expect("headers" in netSummary).toBe(false);
    expect("responseHeaders" in netSummary).toBe(false);
    expect("postData" in netSummary).toBe(false);

    // 6. Browser profile & tab listing schemas + RPC registration
    expect(BrowserListProfilesParamsSchema.parse({})).toEqual({ includeSize: false });
    expect(RpcMethodSchemas["browser.list_profiles"].parse({ includeSize: true })).toEqual({
      includeSize: true,
    });

    const profileSummary = BrowserProfileSummarySchema.parse({
      profileId: "work-sso",
      activeLeaseCount: 1,
      streamActive: false,
      daemonRunning: true,
      sizeBytes: null,
      lastUsedAt: now,
      lastSsoHealth: {
        profileId: "work-sso",
        status: "healthy",
        currentUrl: "https://portal.example.com",
        checkedAt: now,
      },
      leases: [lease],
    });
    const profilesRes = BrowserListProfilesResultSchema.parse({ profiles: [profileSummary] });
    expect(profilesRes.profiles).toHaveLength(1);

    expect(BrowserListTabsParamsSchema.parse({ profileId: "work-sso" })).toEqual({
      profileId: "work-sso",
    });
    expect(RpcMethodSchemas["browser.list_tabs"].parse({ profileId: "work-sso" })).toEqual({
      profileId: "work-sso",
    });

    const tabInfo = BrowserTabInfoSchema.parse({
      tabId: "t2",
      targetId: "4C75D3652EFA123E456DD42250474585",
      label: "lease_1_abc",
      title: "Portal",
      url: "https://portal.example.com",
      active: true,
      leaseId: "lease_1",
      sessionId: "sess_1",
      owner: "bot",
    });
    const tabsRes = BrowserListTabsResultSchema.parse({
      profileId: "work-sso",
      daemonRunning: true,
      tabs: [tabInfo],
    });
    expect(tabsRes.tabs[0]?.owner).toBe("bot");

    // 7. NodeRegisterParamsSchema.activeBrowserLeases default & populated
    const regDefault = NodeRegisterParamsSchema.parse({
      nodeId: "node-1",
      name: "Workstation",
      platform: "linux",
      arch: "x64",
      capabilities: { agentBrowser: true, chromiumAvailable: true, agentBrowserVersion: "0.45.1" },
      challengeSignature: "sig",
    });
    expect(regDefault.activeBrowserLeases).toEqual([]);

    const regWithLeases = NodeRegisterParamsSchema.parse({
      nodeId: "node-1",
      name: "Workstation",
      platform: "linux",
      arch: "x64",
      capabilities: { agentBrowser: true, chromiumAvailable: true, agentBrowserVersion: "0.45.1" },
      activeBrowserLeases: [lease],
      challengeSignature: "sig",
    });
    expect(regWithLeases.activeBrowserLeases).toHaveLength(1);
    expect(regWithLeases.activeBrowserLeases[0]?.leaseId).toBe("lease_1");
  });

  it("v0.7.3 PR-2: validates browser takeover records, inputs, profile metadata, and SSO probe leaseId", () => {
    const now = Date.now();

    expect(BrowserTakeoverStatusSchema.options).toEqual([
      "waiting_human",
      "in_progress",
      "completed",
      "cancelled",
      "expired",
      "superseded",
    ]);
    expect(() => BrowserTakeoverStatusSchema.parse("pending")).toThrow();

    expect(BrowserTakeoverOriginSchema.options).toEqual(["bot_request", "human_interrupt"]);
    expect(() => BrowserTakeoverOriginSchema.parse("system")).toThrow();

    expect(BrowserSsoStatusSchema.options).toEqual(["healthy", "expired", "error"]);

    // Minimal takeover record with nullable SQLite fields
    const minimalTakeover = BrowserTakeoverRecordSchema.parse({
      id: "tk_01",
      sessionId: "sess_1",
      botId: null,
      nodeId: "node-1",
      profileId: "work-sso",
      leaseId: null,
      tabLabel: null,
      origin: "bot_request",
      status: "waiting_human",
      reason: "Please complete SSO 2FA verification",
      hintUrl: null,
      checkUrl: null,
      loginUrlPattern: null,
      screenshotArtifactId: null,
      requestedGeneration: 2,
      turnIndex: null,
      resolvedBy: null,
      resolutionNote: null,
      resolvedUrl: null,
      ssoStatus: null,
      resumeDispatchedAt: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: null,
    });
    expect(minimalTakeover.status).toBe("waiting_human");
    expect(minimalTakeover.requestedGeneration).toBe(2);

    // Full takeover record
    const fullTakeover = BrowserTakeoverRecordSchema.parse({
      id: "tk_02",
      sessionId: "sess_1",
      botId: "bot_1",
      nodeId: "node-1",
      profileId: "work-sso",
      leaseId: "lease_1",
      tabLabel: "lease_0_abc123",
      origin: "human_interrupt",
      status: "completed",
      reason: "Human paused bot to solve captcha",
      hintUrl: "https://portal.example.com/login",
      checkUrl: "https://portal.example.com/dashboard",
      loginUrlPattern: "/login",
      screenshotArtifactId: "art_shot_1",
      requestedGeneration: 3,
      turnIndex: 4,
      resolvedBy: "owner",
      resolutionNote: "Logged in with WebAuthn",
      resolvedUrl: "https://portal.example.com/dashboard",
      ssoStatus: "healthy",
      resumeDispatchedAt: now + 5_000,
      createdAt: now,
      updatedAt: now + 5_000,
      expiresAt: now + 1_800_000,
    });
    expect(fullTakeover.ssoStatus).toBe("healthy");
    expect(fullTakeover.turnIndex).toBe(4);
    expect(() =>
      BrowserTakeoverRecordSchema.parse({ ...fullTakeover, requestedGeneration: 0 }),
    ).toThrow();
    expect(() =>
      BrowserTakeoverRecordSchema.parse({ ...fullTakeover, turnIndex: -1 }),
    ).toThrow();

    // Request / Complete / Cancel inputs
    const reqInput = BrowserTakeoverRequestInputSchema.parse({
      nodeId: "node-1",
      profileId: "work-sso",
      leaseId: "lease_1",
      reason: "  Need QR scan for corporate SSO  ",
      hintUrl: "https://sso.example.com/qr",
      checkUrl: "https://app.example.com/home",
      loginUrlPattern: "sso.example.com",
      origin: "bot_request",
    });
    expect(reqInput.reason).toBe("Need QR scan for corporate SSO");
    expect(() =>
      BrowserTakeoverRequestInputSchema.parse({ profileId: "work-sso", reason: "   " }),
    ).toThrow();
    expect(() =>
      BrowserTakeoverRequestInputSchema.parse({
        profileId: "work-sso",
        reason: "Login",
        hintUrl: "not-a-url",
      }),
    ).toThrow();

    const completeInput = BrowserTakeoverCompleteInputSchema.parse({
      runSsoProbe: true,
      checkUrl: "https://app.example.com/home",
      loginUrlPattern: "/login",
      note: "Verified dashboard loaded",
    });
    expect(completeInput.runSsoProbe).toBe(true);
    expect(BrowserTakeoverCompleteInputSchema.parse({})).toEqual({});

    expect(BrowserTakeoverCancelInputSchema.parse({ reason: "User aborted" }).reason).toBe(
      "User aborted",
    );
    expect(BrowserTakeoverCancelInputSchema.parse({})).toEqual({});

    // BrowserProfileMeta & Upsert + BrowserProfileSummary.meta + BrowserSsoProbeParams.leaseId
    const meta = BrowserProfileMetaSchema.parse({
      nodeId: "node-1",
      profileId: "work-sso",
      checkUrl: "https://portal.example.com/home",
      loginUrlPattern: "/login",
      lastSsoStatus: "healthy",
      lastSsoUrl: "https://portal.example.com/home?token=[REDACTED]",
      lastSsoDetail: null,
      lastCheckedAt: now,
      updatedAt: now,
    });
    expect(meta.lastSsoStatus).toBe("healthy");

    const upsert = BrowserProfileMetaUpsertSchema.parse({
      checkUrl: "https://portal.example.com/home",
      loginUrlPattern: "/login",
      lastSsoStatus: "expired",
      lastCheckedAt: now,
    });
    expect(upsert.lastSsoStatus).toBe("expired");
    expect(BrowserProfileMetaUpsertSchema.parse({ checkUrl: null }).checkUrl).toBeNull();
    expect(() =>
      BrowserProfileMetaUpsertSchema.parse({ checkUrl: "invalid-url" }),
    ).toThrow();

    const summaryWithMeta = BrowserProfileSummarySchema.parse({
      profileId: "work-sso",
      activeLeaseCount: 1,
      streamActive: true,
      meta,
      leases: [
        {
          leaseId: "lease_1",
          profileId: "work-sso",
          sessionId: "sess_1",
          tabIndex: 0,
          createdAt: now,
          paused: true,
          takeoverId: "tk_01",
        },
      ],
    });
    expect(summaryWithMeta.meta?.profileId).toBe("work-sso");
    expect(summaryWithMeta.leases?.[0]?.paused).toBe(true);
    expect(summaryWithMeta.leases?.[0]?.takeoverId).toBe("tk_01");

    const ssoProbeInPlace = BrowserSsoProbeParamsSchema.parse({
      profileId: "work-sso",
      checkUrl: "https://portal.example.com/home",
      leaseId: "lease_1",
    });
    expect(ssoProbeInPlace.leaseId).toBe("lease_1");
    expect(ssoProbeInPlace.loginUrlPattern).toBe("login");
  });

  it("v0.7.3 PR-2: validates BrowserStreamEventSchema, BrowserInputEventSchema extensions, BrowserStreamClientControlSchema, and viewerId RPCs", () => {
    const now = Date.now();

    expect(BrowserStreamModeSchema.options).toEqual(["spectate", "interactive"]);

    // 1. Frame (backward-compat & extended with viewerId + captureTimestampMs + agent-browser metadata)
    const legacyFrame = BrowserStreamFrameSchema.parse({
      type: "frame",
      profileId: "work-sso",
      seq: 1,
      data: "/9j/4AAQ",
      metadata: { deviceWidth: 1280, deviceHeight: 720 },
    });
    expect(legacyFrame.mimeType).toBe("image/jpeg");
    expect(legacyFrame.viewerId).toBeUndefined();

    const extendedFrame = BrowserStreamEventSchema.parse({
      type: "frame",
      profileId: "work-sso",
      viewerId: "viewer_1",
      seq: 42,
      data: "/9j/4AAQ",
      captureTimestampMs: now,
      metadata: {
        deviceWidth: 1280,
        deviceHeight: 633,
        offsetTop: 0,
        pageScaleFactor: 1,
        scrollOffsetX: 0,
        scrollOffsetY: 120,
        timestampMs: now,
        captureTimestampMs: now,
      },
    });
    expect(extendedFrame.type).toBe("frame");
    if (extendedFrame.type === "frame") {
      expect(extendedFrame.viewerId).toBe("viewer_1");
      expect(extendedFrame.captureTimestampMs).toBe(now);
      expect(extendedFrame.metadata.scrollOffsetY).toBe(120);
    }

    // 2. All other BrowserStreamEventSchema variants aligned with agent-browser@0.45.1 probe
    expect(
      BrowserStreamEventSchema.parse({ type: "frame_clear", profileId: "work-sso", viewerId: "v1" })
        .type,
    ).toBe("frame_clear");

    const statusEvt = BrowserStreamEventSchema.parse({
      type: "status",
      profileId: "work-sso",
      viewerId: "v1",
      connected: true,
      screencasting: true,
      recording: false,
      viewportWidth: 1280,
      viewportHeight: 720,
      engine: "chrome",
      mode: "interactive",
      interactiveLockedByOther: false,
      pausedBotCount: 1,
    });
    expect(statusEvt.type).toBe("status");

    const streamTab = BrowserStreamTabInfoSchema.parse({
      tabId: "t1",
      targetId: "8E63DB89FE25554B9BC1C3F2DDC102E4",
      label: "lease_0_abc123",
      title: "Portal Login",
      url: "https://portal.example.com/login",
      active: true,
      leaseId: "lease_1",
      sessionId: "sess_1",
      owner: "bot",
      paused: true,
    });
    const tabsEvt = BrowserStreamEventSchema.parse({
      type: "tabs",
      profileId: "work-sso",
      viewerId: "v1",
      tabs: [streamTab, { tabId: "t2", url: "about:blank", active: false }],
      timestamp: now,
    });
    expect(tabsEvt.type).toBe("tabs");
    if (tabsEvt.type === "tabs") {
      expect(tabsEvt.tabs).toHaveLength(2);
      expect(tabsEvt.tabs[0]?.paused).toBe(true);
      expect(tabsEvt.tabs[1]?.owner).toBeUndefined();
    }

    expect(
      BrowserStreamEventSchema.parse({
        type: "url",
        profileId: "work-sso",
        url: "https://portal.example.com/home#done",
        timestamp: now,
      }).type,
    ).toBe("url");

    expect(
      BrowserStreamEventSchema.parse({
        type: "pointer",
        x: 420,
        y: 180,
        action: "click",
        label: "Bot click",
        timestamp: now,
      }).type,
    ).toBe("pointer");

    const readyEvt = BrowserStreamEventSchema.parse({
      type: "stream_ready",
      profileId: "work-sso",
      viewerId: "v1",
      streamPort: 42409,
      mode: "spectate",
      nodePlatform: "darwin",
      pausedBotCount: 0,
    });
    expect(readyEvt.type).toBe("stream_ready");

    expect(
      BrowserStreamEventSchema.parse({
        type: "stream_closed",
        profileId: "work-sso",
        viewerId: "v1",
        reason: "profile_closed",
      }).type,
    ).toBe("stream_closed");

    const errEvt = BrowserStreamEventSchema.parse({
      type: "error",
      code: "READ_ONLY_SPECTATE",
      message: "Switch to interactive mode to send input",
    });
    expect(errEvt.type).toBe("error");

    // 3. BrowserInputEventSchema backward compat + modifiers/buttons/commands/windowsVirtualKeyCode/touch
    const mouseEvt = BrowserInputEventSchema.parse({
      type: "input_mouse",
      eventType: "mousePressed",
      x: 488,
      y: 124,
      button: "left",
      buttons: 1,
      clickCount: 1,
      modifiers: 8,
    });
    expect(mouseEvt.type).toBe("input_mouse");
    if (mouseEvt.type === "input_mouse") {
      expect(mouseEvt.modifiers).toBe(8);
      expect(mouseEvt.buttons).toBe(1);
    }

    const kbCmdEvt = BrowserInputEventSchema.parse({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      modifiers: 2,
      commands: ["selectAll"],
    });
    expect(kbCmdEvt.type).toBe("input_keyboard");
    if (kbCmdEvt.type === "input_keyboard") {
      expect(kbCmdEvt.commands).toEqual(["selectAll"]);
      expect(kbCmdEvt.windowsVirtualKeyCode).toBe(65);
    }

    const kbCharEvt = BrowserInputEventSchema.parse({
      type: "input_keyboard",
      eventType: "char",
      text: "你好",
    });
    expect(kbCharEvt.type).toBe("input_keyboard");

    const touchEvt = BrowserInputEventSchema.parse({
      type: "input_touch",
      eventType: "touchStart",
      touchPoints: [{ x: 100, y: 200 }],
      modifiers: 0,
    });
    expect(touchEvt.type).toBe("input_touch");

    const insertEvt = BrowserInputEventSchema.parse({
      type: "insert_text",
      text: "秘密CJK密码テスト🚀",
    });
    expect(insertEvt.type).toBe("insert_text");

    // 4. BrowserStreamClientControlSchema (ack + set_mode + input events)
    expect(BrowserStreamClientControlSchema.parse({ type: "ack", seq: 9 })).toEqual({
      type: "ack",
      seq: 9,
    });
    expect(
      BrowserStreamClientControlSchema.parse({
        type: "set_mode",
        mode: "interactive",
        leaseId: "lease_1",
        takeoverId: "tk_01",
      }),
    ).toEqual({
      type: "set_mode",
      mode: "interactive",
      leaseId: "lease_1",
      takeoverId: "tk_01",
    });
    expect(BrowserStreamClientControlSchema.parse(kbCmdEvt)).toEqual(kbCmdEvt);
    expect(BrowserStreamClientControlSchema.parse(insertEvt)).toEqual(insertEvt);
    expect(() => BrowserStreamClientControlSchema.parse({ type: "unknown_cmd" })).toThrow();

    // 5. Optional viewerId on stream RPCs (backward-compatible + multi-viewer)
    expect(BrowserStreamStartParamsSchema.parse({ profileId: "work-sso" })).toEqual({
      profileId: "work-sso",
      maxFps: 15,
    });
    expect(
      BrowserStreamStartParamsSchema.parse({
        profileId: "work-sso",
        viewerId: "viewer_1",
        maxFps: 10,
      }),
    ).toEqual({ profileId: "work-sso", viewerId: "viewer_1", maxFps: 10 });

    expect(BrowserStreamStopParamsSchema.parse({ profileId: "work-sso" }).viewerId).toBeUndefined();
    expect(
      BrowserStreamStopParamsSchema.parse({ profileId: "work-sso", viewerId: "viewer_1" }).viewerId,
    ).toBe("viewer_1");

    expect(
      BrowserStreamAckSchema.parse({ profileId: "work-sso", viewerId: "viewer_1", seq: 12 }),
    ).toEqual({ profileId: "work-sso", viewerId: "viewer_1", seq: 12 });

    expect(
      BrowserStreamInputRpcSchema.parse({
        profileId: "work-sso",
        viewerId: "viewer_1",
        event: mouseEvt,
      }).viewerId,
    ).toBe("viewer_1");

    const streamEventRpc = BrowserStreamEventRpcSchema.parse({
      profileId: "work-sso",
      viewerId: "viewer_1",
      event: tabsEvt,
    });
    expect(streamEventRpc.event.type).toBe("tabs");
    expect(RpcMethodSchemas["browser.stream_event"].parse(streamEventRpc).viewerId).toBe("viewer_1");
  });

  it("v0.7.3 PR-2: validates lease pause/resume, tab focus/close, navigate, online doctor sync, capabilities update, and OutboundAction.url", () => {
    const now = Date.now();

    // 1. Lease pause/resume & tab focus/close & navigate RPCs
    expect(
      RpcMethodSchemas["browser.pause_lease"].parse({ leaseId: "lease_1", takeoverId: "tk_01" }),
    ).toEqual({ leaseId: "lease_1", takeoverId: "tk_01" });
    expect(BrowserPauseLeaseParamsSchema.parse({ leaseId: "lease_1" })).toEqual({
      leaseId: "lease_1",
    });

    expect(
      RpcMethodSchemas["browser.resume_lease"].parse({ leaseId: "lease_1", takeoverId: "tk_01" }),
    ).toEqual({ leaseId: "lease_1", takeoverId: "tk_01" });
    expect(BrowserResumeLeaseParamsSchema.parse({ leaseId: "lease_1" })).toEqual({
      leaseId: "lease_1",
    });

    expect(
      RpcMethodSchemas["browser.focus_tab"].parse({ profileId: "work-sso", target: "t2" }),
    ).toEqual({ profileId: "work-sso", target: "t2" });
    expect(
      BrowserFocusTabParamsSchema.parse({ profileId: "work-sso", target: "lease_0_abc" }).target,
    ).toBe("lease_0_abc");

    expect(
      RpcMethodSchemas["browser.close_tab"].parse({ profileId: "work-sso", target: "t2" }),
    ).toEqual({ profileId: "work-sso", target: "t2" });
    expect(
      BrowserCloseTabParamsSchema.parse({ profileId: "work-sso", target: "t2" }).target,
    ).toBe("t2");

    expect(BrowserNavigateActionSchema.options).toEqual(["open", "back", "forward", "reload"]);
    expect(
      RpcMethodSchemas["browser.navigate"].parse({
        profileId: "work-sso",
        leaseId: "lease_1",
        action: "open",
        url: "https://portal.example.com",
      }).url,
    ).toBe("https://portal.example.com");
    expect(
      BrowserNavigateParamsSchema.parse({ profileId: "work-sso", action: "reload" }).action,
    ).toBe("reload");
    expect(
      BrowserNavigateParamsSchema.parse({ profileId: "work-sso", action: "back" }).action,
    ).toBe("back");
    // `open` requires `url`
    expect(() =>
      BrowserNavigateParamsSchema.parse({ profileId: "work-sso", action: "open" }),
    ).toThrow();
    expect(() =>
      BrowserNavigateParamsSchema.parse({
        profileId: "work-sso",
        action: "open",
        url: "not-a-url",
      }),
    ).toThrow();

    // 2. Online node.doctor_sync & node.capabilities_update
    expect(NodeDoctorSyncParamsSchema.parse({})).toEqual({ scope: "browser", dryRun: false });
    expect(
      RpcMethodSchemas["node.doctor_sync"].parse({ scope: "all", dryRun: true }),
    ).toEqual({ scope: "all", dryRun: true });
    expect(() => NodeDoctorSyncParamsSchema.parse({ scope: "invalid" })).toThrow();

    const syncResult = NodeDoctorSyncResultSchema.parse({
      scope: "browser",
      platform: "linux",
      arch: "x64",
      targetKey: "linux-x86_64",
      dryRun: false,
      actions: [
        {
          name: "agent-browser",
          kind: "npm_package",
          version: "0.45.1",
          status: "installed",
          installedPath: "/home/user/.nous/tools/node_modules/.bin/agent-browser",
        },
      ],
      allSynced: true,
      doctor: {
        platform: "linux",
        arch: "x64",
        nodeVersion: "v22.14.0",
        osSandbox: "none",
        checks: [
          {
            name: "agent-browser",
            status: "ok",
            expectedVersion: "0.45.1",
            detectedVersion: "agent-browser 0.45.1",
            path: "/home/user/.nous/tools/node_modules/.bin/agent-browser",
          },
          { name: "chrome", status: "ok", path: "/usr/bin/google-chrome" },
        ],
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: true,
          agentBrowser: true,
          chromiumAvailable: true,
          agentBrowserVersion: "0.45.1",
          osSandbox: "none",
          cow: "none",
        },
        healthy: true,
      },
      durationMs: 2450,
    });
    expect(syncResult.allSynced).toBe(true);
    expect(syncResult.doctor.capabilities.agentBrowserVersion).toBe("0.45.1");

    const capUpdate = RpcMethodSchemas["node.capabilities_update"].parse({
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: true,
        chromiumAvailable: true,
        agentBrowserVersion: "0.45.1",
      },
      timestamp: now,
    });
    expect(capUpdate.capabilities.agentBrowser).toBe(true);
    expect(
      NodeCapabilitiesUpdateParamsSchema.parse({
        nodeId: "node-1",
        capabilities: { agentBrowser: true },
      }).capabilities.agentBrowser,
    ).toBe(true);

    // 3. OutboundActionSchema optional url + default {} payload (100% backward compat)
    const legacyAction = OutboundActionSchema.parse({
      id: "approve_once",
      label: "Approve Once",
      style: "primary",
      payload: { approvalId: "appr_1", decision: "allow_once" },
    });
    expect(legacyAction.payload).toEqual({ approvalId: "appr_1", decision: "allow_once" });
    expect(legacyAction.url).toBeUndefined();

    const urlAction = OutboundActionSchema.parse({
      id: "open_takeover",
      label: "立即接管登录",
      style: "primary",
      url: "https://nous.example.com/#/browser?node=node-1&profile=work-sso&takeover=tk_01",
    });
    expect(urlAction.payload).toEqual({});
    expect(urlAction.url).toBe(
      "https://nous.example.com/#/browser?node=node-1&profile=work-sso&takeover=tk_01",
    );
    expect(() =>
      OutboundActionSchema.parse({
        id: "bad_url",
        label: "Bad",
        url: "not-a-valid-url",
      }),
    ).toThrow();
  });

  it("Part D Wave 1: validates all desktop-cua schemas, defaults, bounds, RPC methods, NodeCapabilities, and zero node:* imports", () => {
    // 0. Pure Zod Layer 0 invariant: desktop-cua.ts must contain zero `node:*` imports
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const desktopCuaSrc = readFileSync(resolve(currentDir, "desktop-cua.ts"), "utf8");
    expect(desktopCuaSrc).not.toMatch(/from\s+["']node:/);

    // 1. Core enums & error code table
    expect(DesktopCuaProviderSchema.options).toEqual([
      "macos-ax",
      "windows-uia",
      "linux-atspi",
      "none",
    ]);
    expect(DesktopCuaPermissionStateSchema.options).toEqual(["granted", "denied", "unknown"]);
    expect(DesktopCuaFocusPolicySchema.options).toEqual(["background_only", "allow_focus"]);
    expect(DesktopCuaSensitiveCategorySchema.options).toEqual([
      "password_manager",
      "security_agent",
      "terminal",
      "browser",
      "im_mail",
      "system_settings",
      "none",
    ]);
    expect(DesktopCuaActionNameSchema.options).toEqual([
      "click",
      "double_click",
      "right_click",
      "set_value",
      "type_text",
      "press_key",
      "scroll",
      "focus",
      "move_resize",
      "launch_app",
    ]);
    expect(DesktopCuaErrorCodeSchema.options).toHaveLength(22);
    for (const code of DesktopCuaErrorCodeSchema.options) {
      const rpcNum = DESKTOP_CUA_JSONRPC_ERROR_CODES[code];
      expect(rpcNum).toBeLessThanOrEqual(-32000);
      expect(rpcNum).toBeGreaterThanOrEqual(-32099);
    }

    // 2. Policy defaults (enabled=false by default) and range bounds
    const defaultPolicy = DesktopCuaPolicySchema.parse({});
    expect(defaultPolicy).toEqual({
      enabled: false,
      mode: "allowlist_only",
      allowlistApps: [],
      denylistApps: [],
      allowUnlistedApps: false,
      allowInsecureTransport: false,
      screenshotTtlMs: 900_000,
      maxScreenshotWidth: 1280,
      defaultFocusPolicy: "background_only",
    });
    expect(() => DesktopCuaPolicySchema.parse({ screenshotTtlMs: 59_999 })).toThrow();
    expect(() => DesktopCuaPolicySchema.parse({ screenshotTtlMs: 86_400_001 })).toThrow();
    expect(() => DesktopCuaPolicySchema.parse({ maxScreenshotWidth: 319 })).toThrow();
    expect(() => DesktopCuaPolicySchema.parse({ maxScreenshotWidth: 1921 })).toThrow();
    expect(() => DesktopCuaAppRuleSchema.parse({ appId: "   " })).toThrow();
    expect(DesktopCuaAppRuleSchema.parse({ appId: "  com.example.app  " })).toEqual({
      appId: "com.example.app",
      allowWrite: false,
    });

    // 3. Capabilities & NodeCapabilitiesSchema backward compatibility
    const legacyCaps = NodeCapabilitiesSchema.parse({});
    expect(legacyCaps.desktopCua).toBeUndefined();

    const capsWithDesktopCua = NodeCapabilitiesSchema.parse({
      acpProviders: ["codex-acp"],
      desktopCua: {
        available: true,
        provider: "macos-ax",
        backgroundInput: true,
        helperVersion: "0.7.4",
        responsibleProcess: "dev.nous.cua-helper",
        sessionState: "active",
        permissions: { accessibility: "granted", screenRecording: "granted" },
      },
    });
    expect(capsWithDesktopCua.desktopCua?.available).toBe(true);
    expect(capsWithDesktopCua.desktopCua?.provider).toBe("macos-ax");

    const lockedCaps = DesktopCuaCapabilitiesSchema.parse({
      available: false,
      provider: "macos-ax",
      backgroundInput: false,
      sessionState: "locked",
      unavailableReason: "DESKTOP_SESSION_LOCKED",
    });
    expect(lockedCaps.unavailableReason).toBe("DESKTOP_SESSION_LOCKED");

    // 4. Verified app identity, rect, apps, windows, recursive A11y tree, diff, snapshot, screenshot, action
    const appIdentity = DesktopCuaVerifiedAppIdentitySchema.parse({
      appId: "com.example.editor",
      pid: 4210,
      processStartTimeMs: 1766653200000,
      bundleId: "com.example.editor",
      executablePath: "/Applications/ExampleEditor.app/Contents/MacOS/ExampleEditor",
      signingTeamId: "TEAM123456",
      codeSignValid: true,
      elevated: false,
      sensitiveCategory: "none",
    });
    expect(appIdentity.codeSignValid).toBe(true);
    expect(() => DesktopCuaRectSchema.parse({ x: 0, y: 0, width: -1, height: 10 })).toThrow();

    const appInfo = DesktopCuaAppInfoSchema.parse({
      app: appIdentity,
      name: "Example Editor",
      active: true,
      windowCount: 2,
    });
    expect(DesktopCuaAppsResultSchema.parse({ apps: [appInfo] }).apps).toHaveLength(1);

    const winInfo = DesktopCuaWindowInfoSchema.parse({
      windowId: "win_1",
      pid: 4210,
      title: "Main",
      app: appIdentity,
      bounds: { x: 10, y: 20, width: 1280, height: 800 },
    });
    expect(winInfo.dpiScale).toBe(1);
    expect(winInfo.minimized).toBe(false);
    expect(winInfo.focused).toBe(false);
    expect(winInfo.elevated).toBe(false);
    expect(DesktopCuaWindowsResultSchema.parse({ windows: [winInfo] }).windows).toHaveLength(1);

    const recursiveNode = DesktopCuaA11yNodeSchema.parse({
      ref: "@u0",
      role: "window",
      children: [
        {
          ref: "@u1",
          role: "group",
          children: [
            {
              ref: "@u2",
              role: "secure_text_field",
              value: DESKTOP_CUA_PASSWORD_REDACTED,
              isPassword: true,
              interactive: true,
            },
          ],
        },
      ],
    });
    expect(recursiveNode.children?.[0]?.children?.[0]?.isPassword).toBe(true);

    const diff = DesktopCuaTreeDiffSchema.parse({
      baseSnapshotId: "snap_001",
      added: [{ ref: "@u4", role: "button", name: "Continue", interactive: true }],
      removedRefs: ["@u2"],
      changed: [{ ref: "@u1", fields: { enabled: false, name: "Loading..." } }],
    });
    expect(diff.changed[0]?.fields.enabled).toBe(false);

    const snapParams = DesktopCuaSnapshotParamsSchema.parse({ windowId: "win_1" });
    expect(snapParams).toEqual({
      windowId: "win_1",
      maxDepth: 6,
      interactiveOnly: true,
      delta: false,
    });
    expect(() => DesktopCuaSnapshotParamsSchema.parse({ windowId: "win_1", maxDepth: 0 })).toThrow();
    expect(() => DesktopCuaSnapshotParamsSchema.parse({ windowId: "win_1", maxDepth: 17 })).toThrow();

    const shotParams = DesktopCuaScreenshotParamsSchema.parse({ windowId: "win_1" });
    expect(shotParams).toEqual({
      windowId: "win_1",
      annotated: false,
      format: "jpeg",
      quality: 82,
    });
    expect(() => DesktopCuaScreenshotParamsSchema.parse({ windowId: "win_1", quality: 29 })).toThrow();
    expect(() => DesktopCuaScreenshotParamsSchema.parse({ windowId: "win_1", quality: 96 })).toThrow();

    const preflightResult = DesktopCuaPreflightResultSchema.parse({
      allowed: false,
      reason: "APP_NOT_ALLOWLISTED",
      policyDecision: "require_l2",
      denyAllowSession: true,
      app: appIdentity,
      windowTitle: "Main",
    });
    expect(preflightResult.policyDecision).toBe("require_l2");

    const pt = DesktopCuaPointSchema.parse({
      x: 0.5,
      y: 0.25,
      space: "window_norm",
      screenshotId: "shot_1",
    });
    expect(pt.space).toBe("window_norm");

    const actionParams = DesktopCuaActionParamsSchema.parse({
      windowId: "win_1",
      action: "scroll",
      direction: "down",
      amount: 320,
      focusPolicy: "background_only",
    });
    expect(actionParams.amount).toBe(320);
    expect(() =>
      DesktopCuaActionParamsSchema.parse({
        action: "press_key",
        keys: ["a", "b", "c", "d", "e", "f", "g", "h", "i"],
      }),
    ).toThrow();
    expect(() =>
      DesktopCuaActionParamsSchema.parse({
        action: "scroll",
        amount: 20_001,
      }),
    ).toThrow();

    const actionRes = DesktopCuaActionResultSchema.parse({
      ok: true,
      action: "click",
      windowId: "win_1",
      tierUsed: "a11y_semantic",
      focusChanged: false,
    });
    expect(actionRes.tierUsed).toBe("a11y_semantic");

    // 5. All 7 computer.* RPC methods registered in RpcMethodSchemas
    expect(RpcMethodSchemas["computer.capabilities"].parse({})).toEqual({});
    expect(RpcMethodSchemas["computer.apps"].parse({})).toEqual({});
    expect(RpcMethodSchemas["computer.windows"].parse({})).toEqual({ includeMinimized: true });
    expect(
      RpcMethodSchemas["computer.preflight"].parse({ windowId: "win_1", operation: "screenshot" }),
    ).toEqual({ windowId: "win_1", operation: "screenshot" });
    expect(RpcMethodSchemas["computer.snapshot"].parse({ windowId: "win_1" }).maxDepth).toBe(6);
    expect(RpcMethodSchemas["computer.screenshot"].parse({ windowId: "win_1" }).format).toBe("jpeg");
    expect(
      RpcMethodSchemas["computer.action"].parse({
        windowId: "win_1",
        action: "click",
        target: "@u1",
      }).action,
    ).toBe("click");

    // 6. Helper JSON-RPC 2.0 envelope mutual exclusivity (result vs error)
    expect(
      DesktopCuaHelperRequestSchema.parse({
        jsonrpc: "2.0",
        id: 1,
        method: "capabilities",
        params: {},
      }).method,
    ).toBe("capabilities");
    expect(
      DesktopCuaHelperResponseSchema.parse({
        jsonrpc: "2.0",
        id: 1,
        result: { ok: true },
      }),
    ).toBeTruthy();
    expect(
      DesktopCuaHelperResponseSchema.parse({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: DESKTOP_CUA_JSONRPC_ERROR_CODES.DESKTOP_SESSION_LOCKED,
          message: "Locked",
          data: { errorCode: "DESKTOP_SESSION_LOCKED" },
        },
      }),
    ).toBeTruthy();
    // Neither result nor error -> rejected
    expect(() => DesktopCuaHelperResponseSchema.parse({ jsonrpc: "2.0", id: 1 })).toThrow();
    // Both result and error -> rejected
    expect(() =>
      DesktopCuaHelperResponseSchema.parse({
        jsonrpc: "2.0",
        id: 1,
        result: { ok: true },
        error: { code: -32000, message: "conflict" },
      }),
    ).toThrow();

    // 7. Tool category classification for computer tools
    expect(classifyToolCategory("nous_computer_click")).toBe("computer");
    expect(classifyToolCategory("nous_computer_snapshot")).toBe("computer");
    expect(classifyToolCategory("mcp__nous-hub__nous_computer_action")).toBe("computer");
    expect(classifyToolCategory("mcp:nous-hub:nous_computer_windows")).toBe("computer");
    expect(classifyToolCategory("nous-hub/nous_computer_apps")).toBe("computer");
    expect(classifyToolCategory("desktop_cua_capture")).toBe("computer");
    expect(classifyToolCategory("computer.screenshot")).toBe("computer");
  });

  it("Part D Wave 1: enforces dual-profile physical isolation for node.desktopCua while keeping schemaVersion 1 backward compatible", () => {
    const work = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-cua-iso-test" });
    const home = buildDefaultProfileConfig("home", { baseDir: "/tmp/nous-cua-iso-test" });

    // Backward compatibility: schemaVersion=1 without node.desktopCua remains valid
    expect(work.schemaVersion).toBe(1);
    expect(work.node.desktopCua).toBeUndefined();
    expect(NousProfileConfigSchema.parse(work).node.desktopCua).toBeUndefined();
    expect(assertProfilesPhysicallyIsolated([work, home])).toEqual({ isolated: true, violations: [] });

    // Only 1 profile enabling desktopCua (even with allowlist_with_l2 / allowUnlistedApps) is allowed
    const workOnlyEnabled = NousProfileConfigSchema.parse({
      ...work,
      node: {
        ...work.node,
        desktopCua: {
          enabled: true,
          mode: "allowlist_with_l2",
          allowUnlistedApps: true,
          allowlistApps: [{ appId: "com.example.work-ide", allowWrite: true }],
        },
      },
    });
    expect(assertProfilesPhysicallyIsolated([workOnlyEnabled, home])).toEqual({
      isolated: true,
      violations: [],
    });

    // Both profiles enabling desktopCua with allowlist_only, allowUnlistedApps=false, non-empty disjoint allowlists -> PASS
    const workStrict = NousProfileConfigSchema.parse({
      ...work,
      node: {
        ...work.node,
        desktopCua: {
          enabled: true,
          mode: "allowlist_only",
          allowUnlistedApps: false,
          allowlistApps: [
            { appId: "com.example.work-ide", allowWrite: true },
            { appId: "C:\\Program Files\\WorkApp\\work.exe", allowWrite: false },
          ],
        },
      },
    });
    const homeStrict = NousProfileConfigSchema.parse({
      ...home,
      node: {
        ...home.node,
        desktopCua: {
          enabled: true,
          mode: "allowlist_only",
          allowUnlistedApps: false,
          allowlistApps: [
            { appId: "com.example.home-notes", allowWrite: true },
            { appId: "C:\\Program Files\\HomeApp\\home.exe", allowWrite: false },
          ],
        },
      },
    });
    expect(assertProfilesPhysicallyIsolated([workStrict, homeStrict])).toEqual({
      isolated: true,
      violations: [],
    });
    expect(() => ensureProfilesPhysicallyIsolated([workStrict, homeStrict])).not.toThrow();

    // Violation 1: allowUnlistedApps=true on co-resident enabled profile
    const homeUnlisted = NousProfileConfigSchema.parse({
      ...homeStrict,
      node: {
        ...homeStrict.node,
        desktopCua: { ...homeStrict.node.desktopCua!, allowUnlistedApps: true },
      },
    });
    const rUnlisted = assertProfilesPhysicallyIsolated([workStrict, homeUnlisted]);
    expect(rUnlisted.isolated).toBe(false);
    expect(rUnlisted.violations.some((v) => v.includes("allowUnlistedApps must be false"))).toBe(true);

    // Violation 2: mode="allowlist_with_l2" on co-resident enabled profile
    const homeL2Mode = NousProfileConfigSchema.parse({
      ...homeStrict,
      node: {
        ...homeStrict.node,
        desktopCua: { ...homeStrict.node.desktopCua!, mode: "allowlist_with_l2" },
      },
    });
    const rMode = assertProfilesPhysicallyIsolated([workStrict, homeL2Mode]);
    expect(rMode.isolated).toBe(false);
    expect(rMode.violations.some((v) => v.includes('mode must be "allowlist_only"'))).toBe(true);

    // Violation 3: empty allowlistApps on co-resident enabled profile
    const homeEmpty = NousProfileConfigSchema.parse({
      ...homeStrict,
      node: {
        ...homeStrict.node,
        desktopCua: { ...homeStrict.node.desktopCua!, allowlistApps: [] },
      },
    });
    const rEmpty = assertProfilesPhysicallyIsolated([workStrict, homeEmpty]);
    expect(rEmpty.isolated).toBe(false);
    expect(rEmpty.violations.some((v) => v.includes("allowlistApps must be non-empty"))).toBe(true);

    // Violation 4: overlapping allowlistApps (case & path-separator normalized!)
    expect(normalizeDesktopCuaAppId("C:\\Program Files\\WorkApp\\work.exe")).toBe(
      normalizeDesktopCuaAppId("c:/program files/workapp/work.exe/"),
    );
    const homeOverlap = NousProfileConfigSchema.parse({
      ...homeStrict,
      node: {
        ...homeStrict.node,
        desktopCua: {
          ...homeStrict.node.desktopCua!,
          allowlistApps: [
            { appId: "COM.EXAMPLE.WORK-IDE", allowWrite: false },
            { appId: "c:/program files/workapp/work.exe", allowWrite: false },
          ],
        },
      },
    });
    const rOverlap = assertProfilesPhysicallyIsolated([workStrict, homeOverlap]);
    expect(rOverlap.isolated).toBe(false);
    expect(rOverlap.violations.some((v) => v.includes("overlapping node.desktopCua.allowlistApps"))).toBe(
      true,
    );
    expect(rOverlap.violations.some((v) => v.includes("com.example.work-ide"))).toBe(true);
    expect(rOverlap.violations.some((v) => v.includes("c:/program files/workapp/work.exe"))).toBe(true);
    expect(() => ensureProfilesPhysicallyIsolated([workStrict, homeOverlap])).toThrow(
      /isolation violated/i,
    );

    // Violation 5: wildcard allowlist entry on co-resident enabled profile
    const homeWildcard = NousProfileConfigSchema.parse({
      ...homeStrict,
      node: {
        ...homeStrict.node,
        desktopCua: {
          ...homeStrict.node.desktopCua!,
          allowlistApps: [{ appId: "*", allowWrite: false }],
        },
      },
    });
    const rWildcard = assertProfilesPhysicallyIsolated([workStrict, homeWildcard]);
    expect(rWildcard.isolated).toBe(false);
    expect(rWildcard.violations.some((v) => v.includes("wildcard"))).toBe(true);
  });

  it("Part D Wave 1: validates golden cross-language NDJSON contract fixtures against all desktop-cua schemas", () => {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const fixturePath = resolve(currentDir, "../fixtures/desktop-cua/ndjson-contract.json");
    const raw = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      schemaVersion: number;
      protocol: string;
      passwordRedactionPlaceholder: string;
      cases: Array<{
        name: string;
        method: string;
        request: unknown;
        response: { jsonrpc: string; id: string | number; result: unknown };
      }>;
      errorCases: Array<{
        name: string;
        errorCode: string;
        request: unknown;
        response: unknown;
      }>;
    };

    expect(raw.schemaVersion).toBe(1);
    expect(raw.passwordRedactionPlaceholder).toBe(DESKTOP_CUA_PASSWORD_REDACTED);
    expect(raw.cases.length).toBeGreaterThanOrEqual(11);
    expect(raw.errorCases.length).toBeGreaterThanOrEqual(5);

    const seenCaseNames = new Set<string>();
    for (const c of raw.cases) {
      seenCaseNames.add(c.name);
      const req = DesktopCuaHelperRequestSchema.parse(c.request);
      expect(req.method).toBe(c.method);

      const res = DesktopCuaHelperResponseSchema.parse(c.response);
      expect("result" in res && res.result !== undefined).toBe(true);

      // Single-line NDJSON round-trip guarantee
      const reqLine = JSON.stringify(req);
      const resLine = JSON.stringify(res);
      expect(reqLine.includes("\n")).toBe(false);
      expect(resLine.includes("\n")).toBe(false);

      switch (c.method) {
        case "capabilities": {
          DesktopCuaCapabilitiesParamsSchema.parse(req.params ?? {});
          DesktopCuaCapabilitiesSchema.parse(c.response.result);
          break;
        }
        case "apps": {
          DesktopCuaAppsParamsSchema.parse(req.params ?? {});
          DesktopCuaAppsResultSchema.parse(c.response.result);
          break;
        }
        case "windows": {
          DesktopCuaWindowsParamsSchema.parse(req.params ?? {});
          DesktopCuaWindowsResultSchema.parse(c.response.result);
          break;
        }
        case "snapshot": {
          DesktopCuaSnapshotParamsSchema.parse(req.params);
          const snap = DesktopCuaSnapshotResultSchema.parse(c.response.result);
          if (c.name === "snapshot_with_password_redaction") {
            expect(snap.redactedPasswordCount).toBe(1);
            const pwdNode = snap.tree[0]?.children?.find((n) => n.isPassword === true);
            expect(pwdNode).toBeDefined();
            expect(pwdNode?.value).toBe(DESKTOP_CUA_PASSWORD_REDACTED);
          }
          if (c.name === "snapshot_delta_with_tree_diff") {
            expect(snap.diff?.baseSnapshotId).toBe("snap_001");
            expect(snap.diff?.added).toHaveLength(1);
            expect(snap.diff?.removedRefs).toContain("@u3");
            expect(snap.diff?.changed[0]?.ref).toBe("@u1");
          }
          break;
        }
        case "screenshot": {
          DesktopCuaScreenshotParamsSchema.parse(req.params);
          const shot = DesktopCuaScreenshotResultSchema.parse(c.response.result);
          expect(shot.redactedRegionsCount).toBeGreaterThanOrEqual(1);
          expect(Buffer.from(shot.base64, "base64").length).toBe(shot.byteSize);
          break;
        }
        case "action": {
          DesktopCuaActionParamsSchema.parse(req.params);
          DesktopCuaActionResultSchema.parse(c.response.result);
          break;
        }
        case "shutdown": {
          expect(DesktopCuaShutdownResultSchema.parse(c.response.result).ok).toBe(true);
          break;
        }
        default:
          throw new Error(`Unexpected fixture method: ${c.method}`);
      }
    }

    // Verify all required canonical happy-path fixture cases exist
    for (const required of [
      "capabilities_macos",
      "capabilities_windows",
      "apps",
      "windows",
      "snapshot_with_password_redaction",
      "snapshot_delta_with_tree_diff",
      "screenshot_annotated_redacted",
      "action_click_ref",
      "action_click_image_px",
      "action_type_text",
      "action_press_key",
      "shutdown",
    ]) {
      expect(seenCaseNames.has(required)).toBe(true);
    }

    // Validate all required structured JSON-RPC error cases
    const seenErrorCodes = new Set<string>();
    for (const ec of raw.errorCases) {
      DesktopCuaHelperRequestSchema.parse(ec.request);
      const errRes = DesktopCuaHelperErrorResponseSchema.parse(ec.response);
      DesktopCuaHelperResponseSchema.parse(ec.response);
      const parsedCode = DesktopCuaErrorCodeSchema.parse(ec.errorCode);
      expect(errRes.error.data?.errorCode).toBe(parsedCode);
      expect(errRes.error.code).toBe(DESKTOP_CUA_JSONRPC_ERROR_CODES[parsedCode]);
      seenErrorCodes.add(parsedCode);
    }

    for (const requiredErr of [
      "DESKTOP_SESSION_LOCKED",
      "ELEVATION_REQUIRED",
      "STALE_ELEMENT_REF",
      "APP_DENYLISTED",
      "PASSWORD_FIELD_BLOCKED",
    ]) {
      expect(seenErrorCodes.has(requiredErr)).toBe(true);
    }
  });

  it("defaults hub.allowInsecureDesktopCuaTransport to false and accepts explicit opt-in", () => {
    const def = buildDefaultProfileConfig("work");
    expect(def.hub.allowInsecureDesktopCuaTransport).toBe(false);

    const parsedExplicit = NousProfileConfigSchema.parse({
      ...def,
      hub: {
        ...def.hub,
        allowInsecureDesktopCuaTransport: true,
      },
    });
    expect(parsedExplicit.hub.allowInsecureDesktopCuaTransport).toBe(true);

    // Omitting the field in legacy profile.json must fail-closed to false
    const legacyHub = { ...def.hub } as Record<string, unknown>;
    delete legacyHub.allowInsecureDesktopCuaTransport;
    const parsedLegacy = NousProfileConfigSchema.parse({
      ...def,
      hub: legacyHub,
    });
    expect(parsedLegacy.hub.allowInsecureDesktopCuaTransport).toBe(false);
  });

  it("v0.8.0 Wave 1: validates one-shot wakeups, Decision Cards, and MCP toolGroups presets", () => {
    // 1. MCP toolGroups & presets (lifecycle is privileged opt-in, excluded from default/all preset)
    expect(MCP_TOOL_GROUPS).toHaveLength(11);
    expect(DEFAULT_MCP_TOOL_GROUPS).toHaveLength(10);
    expect(OPT_IN_MCP_TOOL_GROUPS).toEqual(["lifecycle"]);
    expect(isOptInMcpToolGroup("lifecycle")).toBe(true);
    expect(isOptInMcpToolGroup("core")).toBe(false);
    expect(resolveToolGroupsInput(["coder"])).toEqual([
      "core",
      "decisions",
      "git",
      "scheduling",
      "workstream",
    ]);
    expect(resolveToolGroupsInput(["readonly", "git", "git"])).toEqual(["core", "git"]);
    expect(resolveToolGroupsInput(["all"])).toEqual(
      [...DEFAULT_MCP_TOOL_GROUPS].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    expect(resolveToolGroupsInput(["all"])).not.toContain("lifecycle");
    expect(resolveToolGroupsInput(["all", "lifecycle"])).toContain("lifecycle");
    expect(() => resolveToolGroupsInput(["nonexistent_group"])).toThrow(/Invalid MCP tool group/i);

    // 2. One-shot CronJob & ScheduleWakeupInputSchema
    const onceCron = CronJobSchema.parse({
      id: "wkp_1",
      name: "Check CI",
      scheduleMode: "once",
      cronExpr: "",
      runAt: Date.now() + 60_000,
      autoDelete: false,
      firedAt: null,
      kind: "turn",
      sessionId: "sess_1",
      prompt: "Check CI status",
      enabled: true,
      createdAt: Date.now(),
    });
    expect(onceCron.scheduleMode).toBe("once");
    expect(onceCron.autoDelete).toBe(false);

    expect(
      ScheduleWakeupInputSchema.safeParse({ delaySeconds: 30, prompt: "Ping" }).success,
    ).toBe(true);
    expect(
      ScheduleWakeupInputSchema.safeParse({
        runAt: "2026-12-27T10:00:00Z",
        prompt: "Ping",
      }).success,
    ).toBe(true);
    // Reject both or neither
    expect(
      ScheduleWakeupInputSchema.safeParse({
        delaySeconds: 30,
        runAt: "2026-12-27T10:00:00Z",
        prompt: "Both",
      }).success,
    ).toBe(false);
    expect(ScheduleWakeupInputSchema.safeParse({ prompt: "Neither" }).success).toBe(false);
    expect(ScheduleWakeupInputSchema.safeParse({ delaySeconds: 5, prompt: "Too short" }).success).toBe(
      false,
    );

    // 3. Decision Cards schemas
    const ask = AskDecisionInputSchema.parse({
      title: "Release strategy",
      question: "Deploy canary first?",
      options: [
        { id: "yes", label: "Yes, canary", recommended: true },
        { id: "no", label: "Full rollout" },
      ],
    });
    expect(ask.multiSelect).toBe(false);
    expect(ask.allowCustomText).toBe(true);

    // Reject < 2 options or > 300 char question
    expect(
      AskDecisionInputSchema.safeParse({
        title: "Bad",
        question: "Only one option",
        options: [{ label: "A" }],
      }).success,
    ).toBe(false);
    expect(
      AskDecisionInputSchema.safeParse({
        title: "Bad",
        question: "x".repeat(301),
        options: [{ label: "A" }, { label: "B" }],
      }).success,
    ).toBe(false);

    const rec = DecisionRequestRecordSchema.parse({
      id: "dec_1",
      sessionId: "sess_1",
      botId: "bot_1",
      title: "Release strategy",
      question: "Deploy canary first?",
      options: [
        { id: "yes", label: "Yes, canary", recommended: true },
        { id: "no", label: "Full rollout" },
      ],
      multiSelect: false,
      allowCustomText: true,
      status: "pending",
      requestedGeneration: 1,
      createdAt: Date.now(),
    });
    expect(rec.status).toBe("pending");
    expect(
      DecisionAnswerInputSchema.parse({ selectedOptionIds: ["yes"], customText: "10% first" })
        .selectedOptionIds,
    ).toEqual(["yes"]);
    expect(Object.keys(MCP_TOOL_GROUP_PRESETS)).toEqual([
      "all",
      "coordinator",
      "coder",
      "ops-cua",
      "readonly",
    ]);
  });

  it("v0.8.0 Wave 2: validates self-lifecycle reports, status JSON, REST requests, and MCP tool schemas", () => {
    const now = Date.now();
    const report = PendingLifecycleReportRecordSchema.parse({
      id: "lcr_test-uuid-1234",
      action: "upgrade",
      profile: "work",
      sourceKind: "release",
      fromVersion: "0.7.5",
      targetRef: "v0.8.0",
      originSessionId: "sess_origin_1",
      originBotId: "bot_maint",
      status: "pending",
      createdAt: now,
    });
    expect(report.consumedAt).toBeNull();
    expect(report.summaryMd).toBeNull();

    const statusFile = LifecycleStatusFileSchema.parse({
      operationId: "lcr_test-uuid-1234",
      action: "upgrade",
      profile: "work",
      target: "all",
      sourceKind: "release",
      fromVersion: "0.7.5",
      targetRef: "v0.8.0",
      phase: "verifying",
      runnerPid: 4242,
      detached: true,
      startedAt: now,
      updatedAt: now,
    });
    expect(statusFile.phase).toBe("verifying");

    const restartReq = LifecycleRestartRequestSchema.parse({});
    expect(restartReq.target).toBe("all");
    expect(restartReq.detached).toBe(true);
    expect(restartReq.healthTimeoutSec).toBe(30);

    expect(LifecycleUpgradeRequestSchema.safeParse({ fromRelease: "v0.8.0" }).success).toBe(true);
    expect(LifecycleUpgradeRequestSchema.safeParse({ fromLocal: "/opt/nous-next" }).success).toBe(true);
    expect(LifecycleUpgradeRequestSchema.safeParse({}).success).toBe(false);
    expect(
      LifecycleUpgradeRequestSchema.safeParse({
        fromRelease: "v0.8.0",
        fromLocal: "/opt/nous-next",
      }).success,
    ).toBe(false);

    expect(LifecycleManageToolInputSchema.safeParse({ action: "status" }).success).toBe(true);
    expect(LifecycleManageToolInputSchema.safeParse({ action: "restart" }).success).toBe(true);
    expect(
      LifecycleManageToolInputSchema.safeParse({ action: "restart", fromRelease: "v0.8.0" }).success,
    ).toBe(false);
    expect(
      LifecycleManageToolInputSchema.safeParse({ action: "upgrade", fromRelease: "v0.8.0" }).success,
    ).toBe(true);
    expect(LifecycleManageToolInputSchema.safeParse({ action: "upgrade" }).success).toBe(false);

    const health = HubHealthResponseSchema.parse({
      ok: true,
      version: "0.7.5",
      pid: 1234,
      uptimeMs: 500,
      timestamp: now,
      profile: "work",
      nodes: { total: 1, online: 1, onlineIds: ["node-1"] },
    });
    expect(health.nodes.online).toBe(1);
  });

  it("classifies nous_lifecycle_manage and nous_computer_launch_app as Soft L2 while preserving immutable Hard L2 rules", () => {
    expect(HARD_L2_RULE_IDS).not.toContain("nous_lifecycle_manage");
    expect(HARD_L2_RULE_IDS).not.toContain("hub_tool:nous_lifecycle_manage");
    expect(SOFT_L2_RULE_IDS).toContain("nous_lifecycle_manage");
    expect(SOFT_L2_RULE_IDS).toContain("hub_tool:nous_lifecycle_manage");
    expect(SOFT_L2_RULE_IDS).toContain("hub_tool:nous_computer_launch_app");

    expect(isHardL2Rule("nous_lifecycle_manage")).toBe(false);
    expect(isHardL2Rule("hub_tool:nous_lifecycle_manage")).toBe(false);
    expect(isHardL2Rule("hub_tool:nous_lifecycle_manage:upgrade")).toBe(false);
    expect(isHardL2Rule("hub_tool:nous_lifecycle_manage:restart")).toBe(false);
    expect(isHardL2Rule("hub_tool:nous_computer_launch_app")).toBe(false);

    // Truly dangerous rules remain strictly immutable Hard L2
    for (const hardRule of [
      "nous_channel_send",
      "hub_tool:nous_channel_send",
      "hub_tool:nous_channel_send:feishu",
      "privilege_escalation",
      "git_push_dangerous",
      "git_reset_hard",
      "git_clean_force",
      "system_destructive_cmd",
      "sql_destructive_ddl",
      "remote_script_pipe_shell",
      "chmod_recursive_777",
      "hub_hook:guard_1",
    ]) {
      expect(isHardL2Rule(hardRule), `expected Hard L2 for ${hardRule}`).toBe(true);
    }

    const inspected = inspectApprovalRuleOverrides({
      "hub_tool:nous_lifecycle_manage": "allow_l1",
      "hub_tool:nous_computer_launch_app": "allow_l1",
      nous_channel_send: "allow_l1",
      git_push_dangerous: "allow_l1",
    });
    expect(inspected.sanitized["hub_tool:nous_lifecycle_manage"]).toBe("allow_l1");
    expect(inspected.sanitized["hub_tool:nous_computer_launch_app"]).toBe("allow_l1");
    expect(inspected.sanitized["nous_channel_send"]).toBe("hard_l2");
    expect(inspected.sanitized["git_push_dangerous"]).toBe("hard_l2");
    expect(inspected.blockedHardL2Downgrades).toEqual(["nous_channel_send", "git_push_dangerous"]);
  });

  it("builds deterministic session-scoped Hub MCP server names, matches reserved namespace, and classifies suffixed MCP tools", () => {
    const nameA1 = buildNousHubMcpServerName("sess_alpha_001");
    const nameA2 = buildNousHubMcpServerName("sess_alpha_001");
    const nameB = buildNousHubMcpServerName("sess_beta_002");

    expect(nameA1).toBe(nameA2);
    expect(nameA1).toMatch(/^nous-hub_[0-9a-f]{8}$/);
    expect(nameB).toMatch(/^nous-hub_[0-9a-f]{8}$/);
    expect(nameA1).not.toBe(nameB);
    expect(buildNousHubMcpServerName("   ")).toBe("nous-hub");

    for (const valid of ["nous-hub", "nous_hub", "NOUS-HUB", nameA1, nameB, "nous-hub_deadbeef", "nous-hub-1234"]) {
      expect(isNousHubMcpServerName(valid), `isNousHubMcpServerName(${valid})`).toBe(true);
      expect(isReservedMcpServerName(valid), `isReservedMcpServerName(${valid})`).toBe(true);
    }
    expect(isReservedMcpServerName("nous-hub-x")).toBe(true);
    expect(isReservedMcpServerName("nous-hub_custom-foo")).toBe(true);

    for (const allowed of ["docs-mcp", "my-nous-hub", "nous-docs", "linear-mcp"]) {
      expect(isNousHubMcpServerName(allowed), `isNousHubMcpServerName(${allowed})`).toBe(false);
      expect(isReservedMcpServerName(allowed), `isReservedMcpServerName(${allowed})`).toBe(false);
    }

    // Tool category classification & Zero-Mutation Gate read-only normalization with session-scoped Hub MCP names
    expect(classifyToolCategory(`mcp__${nameA1}__nous_bot_delegate`)).toBe("delegate");
    expect(classifyToolCategory(`mcp__${nameA1}__nous_browser_action`)).toBe("browser");
    expect(classifyToolCategory(`mcp__${nameA1}__nous_computer_screenshot`)).toBe("computer");
    expect(classifyToolCategory(`mcp__${nameA1}__nous_workstream_update`)).toBe("mcp");
    expect(classifyToolCategory(`${nameA1}/nous_bot_list`)).toBe("mcp");
    expect(classifyToolCategory(`nous-hub-1234:nous_schedule_list`)).toBe("mcp");

    expect(isToolCallMutating({ name: `mcp__${nameA1}__nous_bot_list`, toolCategory: "mcp" })).toBe(false);
    expect(isToolCallMutating({ name: `mcp:${nameA1}:nous_session_status`, toolCategory: "mcp" })).toBe(false);
    expect(isToolCallMutating({ name: `${nameA1}/nous_workstream_get`, toolCategory: "mcp" })).toBe(false);
    expect(isToolCallMutating({ name: `mcp__${nameA1}__nous_schedule_wakeup`, toolCategory: "mcp" })).toBe(true);
  });

  it("validates declarative L2 invariant guard schemas, immutable Hard L2 classification, RunTurnParams.invariantGuards, and ApprovalRequest.matchedInvariantGuard", () => {
    expect(InvariantGuardActionSchema.options).toEqual(["deny", "escalate_l2"]);
    expect(InvariantGuardMatchKindSchema.options).toEqual(["cmd", "cmd_regex", "path"]);

    const guard = InvariantGuardRuleSchema.parse({
      invariantId: "global-git-hygiene",
      rule: "Never bypass git hooks.",
      action: "deny",
      matchKind: "cmd",
      pattern: "--no-verify",
    });
    expect(guard.action).toBe("deny");

    expect(() =>
      InvariantGuardRuleSchema.parse({
        invariantId: "too-long",
        rule: "x",
        action: "deny",
        matchKind: "cmd_regex",
        pattern: "a".repeat(257),
      }),
    ).toThrow();

    expect(isHardL2Rule("invariant_guard:global-protected-cfg")).toBe(true);

    const runTurn = RunTurnParamsSchema.parse({
      runId: "run-guard-1",
      sessionId: "sess-guard-1",
      generation: 1,
      provider: "codex-acp",
      model: "gpt-5-codex",
      cwd: "/workspace/repo",
      userPrompt: "Test",
      invariantGuards: [guard],
    });
    expect(runTurn.invariantGuards).toHaveLength(1);
    expect(runTurn.invariantGuards?.[0]?.invariantId).toBe("global-git-hygiene");

    const now = Date.now();
    const matchedGuard = MatchedInvariantGuardSchema.parse({
      invariantId: "global-protected-cfg",
      rule: "Always confirm before editing /etc/ configs.",
      action: "escalate_l2",
      matchKind: "path",
      pattern: "/etc/",
    });
    const apprReq = ApprovalRequestSchema.parse({
      approvalId: "appr-guard-1",
      sessionId: "sess-guard-1",
      runId: "run-guard-1",
      generation: 1,
      source: "acp_permission_request",
      level: "L2",
      toolName: "edit",
      summary: "[Invariant Guard: global-protected-cfg] Edit /etc/hosts",
      matchedRule: "invariant_guard:global-protected-cfg",
      denyAllowSession: true,
      riskTier: "hard_l2",
      matchedInvariantGuard: matchedGuard,
      createdAt: now,
    });
    expect(apprReq.matchedInvariantGuard?.invariantId).toBe("global-protected-cfg");

    const diag = KnowledgeDiagnosticsResultSchema.parse({
      invalidSkills: [],
      shadowedSkills: [],
      staleInvariants: [],
      totalSkills: 0,
      totalInvariants: 1,
      healthy: true,
      malformedInvariantGuards: [
        {
          scope: "global",
          invariantId: "bad-guard",
          rawTag: "[guard:block:cmd=rm]",
          reason: "Invalid guard action",
        },
      ],
    });
    expect(diag.malformedInvariantGuards).toHaveLength(1);
  });

  it("validates ProfileProviderConfigSchema setupRpcTimeoutMs and setupRpcColdStartRetries bounds", () => {
    const base = {
      id: "agy-acp",
      command: "/usr/local/bin/agy",
    };

    // Omitted optional fields stay undefined
    const defaults = ProfileProviderConfigSchema.parse(base);
    expect(defaults.setupRpcTimeoutMs).toBeUndefined();
    expect(defaults.setupRpcColdStartRetries).toBeUndefined();

    // Valid values across boundary range
    expect(
      ProfileProviderConfigSchema.parse({
        ...base,
        setupRpcTimeoutMs: 1,
        setupRpcColdStartRetries: 0,
      }),
    ).toMatchObject({
      setupRpcTimeoutMs: 1,
      setupRpcColdStartRetries: 0,
    });
    expect(
      ProfileProviderConfigSchema.parse({
        ...base,
        setupRpcTimeoutMs: 90_000,
        setupRpcColdStartRetries: 2,
      }),
    ).toMatchObject({
      setupRpcTimeoutMs: 90_000,
      setupRpcColdStartRetries: 2,
    });

    // Invalid setupRpcTimeoutMs rejected (0, negative, float, non-number)
    for (const badTimeout of [0, -1, -5000, 1.5, "30000"]) {
      expect(
        ProfileProviderConfigSchema.safeParse({
          ...base,
          setupRpcTimeoutMs: badTimeout,
        }).success,
      ).toBe(false);
    }

    // Invalid setupRpcColdStartRetries rejected (<0, >2, float, non-number)
    for (const badRetries of [-1, 3, 10, 0.5, "1"]) {
      expect(
        ProfileProviderConfigSchema.safeParse({
          ...base,
          setupRpcColdStartRetries: badRetries,
        }).success,
      ).toBe(false);
    }
  });

  it("validates ProfileProviderConfigSchema turnInactivityTimeoutMs and backgroundTaskHeartbeatMaxMs bounds", () => {
    const base = {
      id: "agy-acp",
      command: "/usr/local/bin/agy",
    };

    // Omitted optional fields stay undefined (adapter falls back to 300_000ms / 1_800_000ms)
    const defaults = ProfileProviderConfigSchema.parse(base);
    expect(defaults.turnInactivityTimeoutMs).toBeUndefined();
    expect(defaults.backgroundTaskHeartbeatMaxMs).toBeUndefined();

    // Valid values accepted (0 explicitly disables; positive integers configure ms)
    expect(
      ProfileProviderConfigSchema.parse({
        ...base,
        turnInactivityTimeoutMs: 0,
        backgroundTaskHeartbeatMaxMs: 0,
      }),
    ).toMatchObject({
      turnInactivityTimeoutMs: 0,
      backgroundTaskHeartbeatMaxMs: 0,
    });
    expect(
      ProfileProviderConfigSchema.parse({
        ...base,
        turnInactivityTimeoutMs: 600_000,
        backgroundTaskHeartbeatMaxMs: 1_800_000,
      }),
    ).toMatchObject({
      turnInactivityTimeoutMs: 600_000,
      backgroundTaskHeartbeatMaxMs: 1_800_000,
    });

    // Invalid turnInactivityTimeoutMs rejected (negative, float, non-number, non-finite)
    for (const badTimeout of [-1, -5_000, 1.5, "300000", Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        ProfileProviderConfigSchema.safeParse({
          ...base,
          turnInactivityTimeoutMs: badTimeout,
        }).success,
      ).toBe(false);
    }

    // Invalid backgroundTaskHeartbeatMaxMs rejected (negative, float, non-number, non-finite)
    for (const badCeiling of [-1, -100, 2.5, "1800000", Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        ProfileProviderConfigSchema.safeParse({
          ...base,
          backgroundTaskHeartbeatMaxMs: badCeiling,
        }).success,
      ).toBe(false);
    }
  });

  it("validates CanonicalTurnEventSchema error variant with optional bounded partialText", () => {
    const baseError = {
      type: "error" as const,
      code: "ACP_TURN_FAILED",
      message: "ACP turn inactivity timeout (300000ms)",
      retryable: true,
    };

    // Backward-compatible without partialText
    const withoutPartial = CanonicalTurnEventSchema.parse(baseError);
    expect(withoutPartial.type).toBe("error");
    if (withoutPartial.type === "error") {
      expect(withoutPartial.partialText).toBeUndefined();
    }

    // Valid partialText up to MAX_ERROR_PARTIAL_TEXT_CHARS
    const maxText = "a".repeat(MAX_ERROR_PARTIAL_TEXT_CHARS);
    const withPartial = CanonicalTurnEventSchema.parse({
      ...baseError,
      partialText: maxText,
    });
    expect(withPartial.type).toBe("error");
    if (withPartial.type === "error") {
      expect(withPartial.partialText).toHaveLength(MAX_ERROR_PARTIAL_TEXT_CHARS);
    }

    // Rejects partialText exceeding MAX_ERROR_PARTIAL_TEXT_CHARS
    expect(
      CanonicalTurnEventSchema.safeParse({
        ...baseError,
        partialText: "a".repeat(MAX_ERROR_PARTIAL_TEXT_CHARS + 1),
      }).success,
    ).toBe(false);
  });

  it("validates pi-acp ProfileProviderConfig fields, NodeCapabilities.providerModels, StepUsageEvent.costUsd, and piAgentDir physical isolation", () => {
    const parsedProv = ProfileProviderConfigSchema.parse({
      id: "pi-acp",
      command: "nous-pi-acp",
      piAgentDir: "/tmp/nous-work/providers/pi",
      piMcpExposure: "codemode",
      piDirectMcpTools: ["nous_ask_decision", "nous_browser_request_takeover"],
    });
    expect(parsedProv.piMcpExposure).toBe("codemode");
    expect(parsedProv.piDirectMcpTools).toEqual(["nous_ask_decision", "nous_browser_request_takeover"]);

    expect(
      ProfileProviderConfigSchema.safeParse({
        id: "pi-acp",
        command: "nous-pi-acp",
        piMcpExposure: "invalid-mode",
      }).success,
    ).toBe(false);

    const caps = NodeCapabilitiesSchema.parse({
      acpProviders: ["pi-acp"],
      providerModels: {
        "pi-acp": [
          {
            id: "gw/model-1",
            label: "Model 1 (gw)",
            contextWindowTokens: 128_000,
            apiKey: "should-be-stripped",
            baseUrl: "https://should-be-stripped.invalid",
          },
        ],
      },
    });
    expect(caps.providerModels?.["pi-acp"]).toEqual([
      { id: "gw/model-1", label: "Model 1 (gw)", contextWindowTokens: 128_000 },
    ]);
    expect(JSON.stringify(caps)).not.toContain("should-be-stripped");

    const stepEvt = CanonicalTurnEventSchema.parse({
      type: "step_usage",
      inputTokens: 1500,
      cachedTokens: 600,
      uncachedInputTokens: 900,
      outputTokens: 120,
      currentContextTokens: 1500,
      costUsd: 0.0042,
    });
    expect(stepEvt.type === "step_usage" && stepEvt.costUsd).toBe(0.0042);

    const work = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-pi-iso-test" });
    const home = buildDefaultProfileConfig("home", { baseDir: "/tmp/nous-pi-iso-test" });
    expect(assertProfilesPhysicallyIsolated([work, home]).isolated).toBe(true);

    const sharedPiDir = "/tmp/shared-pi-dir";
    const workShared = NousProfileConfigSchema.parse({
      ...work,
      node: {
        ...work.node,
        providers: [{ id: "pi-acp", command: "nous-pi-acp", piAgentDir: sharedPiDir }],
      },
    });
    const homeShared = NousProfileConfigSchema.parse({
      ...home,
      node: {
        ...home.node,
        providers: [{ id: "pi-acp", command: "nous-pi-acp", piAgentDir: sharedPiDir }],
      },
    });
    const report = assertProfilesPhysicallyIsolated([workShared, homeShared]);
    expect(report.isolated).toBe(false);
    expect(report.violations.some((v) => v.includes("overlapping piAgentDir"))).toBe(true);
  });

  it("Desktop CUA PR-1: validates script, stateSummary, finalObserve, snapshot filter schemas, computer.script RPC & failover mutation safety", () => {
    expect(DesktopCuaFinalObserveSchema.parse(undefined)).toBe("delta_snapshot");
    expect(DesktopCuaFinalObserveSchema.unwrap().options).toEqual([
      "delta_snapshot",
      "snapshot",
      "screenshot",
      "none",
    ]);

    const filter = DesktopCuaSnapshotFilterSchema.parse({
      role: "  button ",
      nameContains: " Save ",
      maxNodes: 25,
    });
    expect(filter).toEqual({ role: "button", nameContains: "Save", maxNodes: 25 });
    expect(DesktopCuaSnapshotFilterSchema.safeParse({ maxNodes: 0 }).success).toBe(false);
    expect(DesktopCuaSnapshotFilterSchema.safeParse({ maxNodes: 501 }).success).toBe(false);

    const snapWithFilter = DesktopCuaSnapshotParamsSchema.parse({
      windowId: "win-1",
      filter: { role: "button", maxNodes: 10 },
    });
    expect(snapWithFilter.filter).toEqual({ role: "button", maxNodes: 10 });

    const scriptParams = DesktopCuaScriptParamsSchema.parse({
      windowId: "win-1",
      script: "await win.focus(); return 1;",
    });
    expect(scriptParams).toMatchObject({
      windowId: "win-1",
      maxOps: 40,
      timeoutMs: 25_000,
      finalObserve: "delta_snapshot",
    });
    expect(
      DesktopCuaScriptParamsSchema.safeParse({
        windowId: "win-1",
        script: "x".repeat(16_385),
      }).success,
    ).toBe(false);
    expect(
      DesktopCuaScriptParamsSchema.safeParse({
        windowId: "win-1",
        script: "return 1;",
        maxOps: 81,
      }).success,
    ).toBe(false);
    expect(
      DesktopCuaScriptParamsSchema.safeParse({
        windowId: "win-1",
        script: "return 1;",
        timeoutMs: 500,
      }).success,
    ).toBe(false);

    const summary = DesktopCuaStateSummarySchema.parse({
      windowId: "win-1",
      appId: "com.example.app",
      windowTitle: "Main",
      focused: true,
      opsExecuted: 3,
      helperCalls: 4,
      durationMs: 120,
      lastSnapshotId: "snap-4",
    });
    expect(summary.opsExecuted).toBe(3);

    const scriptResult = DesktopCuaScriptResultSchema.parse({
      ok: true,
      windowId: "win-1",
      app: { appId: "com.example.app", pid: 42 },
      result: { ok: true },
      logs: ["step 1"],
      stateSummary: summary,
    });
    expect(scriptResult.ok).toBe(true);
    expect(scriptResult.logs).toEqual(["step 1"]);

    // RPC registration, tool category, and Zero-Mutation Failover Gate
    expect(RpcMethodSchemas["computer.script"]).toBe(DesktopCuaScriptParamsSchema);
    expect(classifyToolCategory("computer.script")).toBe("computer");
    expect(classifyToolCategory("nous_computer_script")).toBe("computer");
    expect(isToolCallMutating({ name: "computer.script" })).toBe(true);
    expect(isToolCallMutating({ name: "nous_computer_script" })).toBe(true);
  });

  it("validates Desktop CUA PR-2 compiled flow schemas, rejects @uN refs and disallowed ops, and wires RPC/failover guards", () => {
    // Slug regex
    expect(DESKTOP_CUA_FLOW_SLUG_REGEX.test("quick-search_1")).toBe(true);
    expect(DESKTOP_CUA_FLOW_SLUG_REGEX.test("../escape")).toBe(false);
    expect(DESKTOP_CUA_FLOW_SLUG_REGEX.test("Upper")).toBe(false);

    // Valid stable locators across all 6 strategies
    expect(
      DesktopCuaFlowLocatorSchema.parse({ strategy: "role_name", role: "button", name: "Submit" }),
    ).toMatchObject({ strategy: "role_name", role: "button", name: "Submit" });
    expect(
      DesktopCuaFlowLocatorSchema.parse({
        strategy: "role_name_contains",
        role: "button",
        nameContains: "Sub",
      }),
    ).toMatchObject({ strategy: "role_name_contains" });
    expect(
      DesktopCuaFlowLocatorSchema.parse({
        strategy: "role_description",
        role: "button",
        descriptionContains: "Run search",
      }),
    ).toMatchObject({ strategy: "role_description" });
    expect(
      DesktopCuaFlowLocatorSchema.parse({ strategy: "name_exact", name: "Submit" }),
    ).toMatchObject({ strategy: "name_exact" });
    expect(
      DesktopCuaFlowLocatorSchema.parse({
        strategy: "path_roles",
        rolePath: ["window", "toolbar", "button"],
        index: 1,
      }),
    ).toMatchObject({ strategy: "path_roles", index: 1 });
    expect(
      DesktopCuaFlowLocatorSchema.parse({
        strategy: "window_norm_point",
        pointNorm: { x: 0.5, y: 0.25 },
      }),
    ).toMatchObject({ strategy: "window_norm_point" });

    // Strict ephemeral @uN ref rejection across every string field
    expect(
      DesktopCuaFlowLocatorSchema.safeParse({ strategy: "role_name", role: "button", name: "@u1" })
        .success,
    ).toBe(false);
    expect(
      DesktopCuaFlowLocatorSchema.safeParse({ strategy: "role_name", role: "@u2", name: "Submit" })
        .success,
    ).toBe(false);
    expect(
      DesktopCuaFlowLocatorSchema.safeParse({
        strategy: "role_name_contains",
        role: "button",
        nameContains: "@U42",
      }).success,
    ).toBe(false);
    expect(
      DesktopCuaFlowLocatorSchema.safeParse({
        strategy: "role_description",
        role: "button",
        descriptionContains: "@u9",
      }).success,
    ).toBe(false);
    expect(
      DesktopCuaFlowLocatorSchema.safeParse({
        strategy: "path_roles",
        rolePath: ["window", "@u3"],
      }).success,
    ).toBe(false);

    // pointNorm strictly disallowed for non-window_norm_point strategies & missing required fields rejected
    expect(
      DesktopCuaFlowLocatorSchema.safeParse({
        strategy: "role_name",
        role: "button",
        name: "Submit",
        pointNorm: { x: 0.5, y: 0.5 },
      }).success,
    ).toBe(false);
    expect(
      DesktopCuaFlowLocatorSchema.safeParse({ strategy: "role_name", role: "button" }).success,
    ).toBe(false);
    expect(
      DesktopCuaFlowLocatorSchema.safeParse({ strategy: "window_norm_point" }).success,
    ).toBe(false);

    // Allowlisted step ops exclude launch_app, move_resize, script
    expect(DesktopCuaFlowStepOpSchema.options).toEqual([
      "click",
      "double_click",
      "right_click",
      "type_text",
      "set_value",
      "press_key",
      "scroll",
      "focus",
      "wait_for",
      "read_value",
      "sleep",
    ]);
    for (const forbiddenOp of ["launch_app", "move_resize", "script"]) {
      expect(DesktopCuaFlowStepOpSchema.safeParse(forbiddenOp).success).toBe(false);
    }

    // Input field, step, assertion, flow, compile/run/heal schemas
    const field = DesktopCuaFlowInputFieldSchema.parse({
      key: "search_query",
      type: "string",
      required: true,
    });
    expect(field.key).toBe("search_query");

    const step = DesktopCuaFlowStepSchema.parse({
      id: "step_1",
      op: "click",
      locators: [{ strategy: "role_name", role: "button", name: "Search" }],
    });
    expect(step.optional).toBe(false);

    const assertion = DesktopCuaFlowAssertionSchema.parse({
      kind: "window_title_contains",
      expected: "Results",
    });
    expect(assertion.kind).toBe("window_title_contains");

    const flow = DesktopCuaFlowSchema.parse({
      slug: "quick-search",
      title: "Quick Search",
      appId: "com.example.app",
      inputs: [field],
      steps: [step],
      assertions: [assertion],
    });
    expect(flow.version).toBe(1);
    expect(flow.platform).toBe("any");

    const runParams = DesktopCuaFlowRunParamsSchema.parse({
      windowId: "win-1",
      flow,
      inputs: { search_query: "hello" },
    });
    expect(runParams.startStepIndex).toBe(0);
    expect(runParams.timeoutMs).toBe(45_000);
    expect(runParams.finalObserve).toBe("delta_snapshot");

    const compileParams = DesktopCuaFlowCompileParamsSchema.parse({
      windowId: "win-1",
      slug: "quick-search",
    });
    expect(compileParams.maxTrajectoryEntries).toBe(64);

    const healParams = DesktopCuaFlowHealParamsSchema.parse({
      slug: "quick-search",
      stepId: "step_1",
      locators: [{ strategy: "role_name", role: "button", name: "Find" }],
      replayRemaining: true,
      windowId: "win-1",
    });
    expect(healParams.replayRemaining).toBe(true);

    const runResult = DesktopCuaFlowRunResultSchema.parse({
      status: "completed",
      slug: "quick-search",
      version: 1,
      windowId: "win-1",
      app: { appId: "com.example.app", pid: 42 },
      stepsExecuted: 1,
      totalSteps: 1,
      assertionsPassed: 1,
      totalAssertions: 1,
      helperCalls: 2,
      durationMs: 25,
      outputs: {},
      stateSummary: {
        windowId: "win-1",
        appId: "com.example.app",
        opsExecuted: 1,
        helperCalls: 2,
        durationMs: 25,
      },
    });
    expect(runResult.status).toBe("completed");

    // RPC registration, tool category, and Zero-Mutation Failover Gate
    expect(RpcMethodSchemas["computer.flow_run"]).toBe(DesktopCuaFlowRunParamsSchema);
    expect(RpcMethodSchemas["computer.flow_compile"]).toBe(DesktopCuaFlowCompileParamsSchema);
    expect(classifyToolCategory("computer.flow_run")).toBe("computer");
    expect(classifyToolCategory("computer.flow_compile")).toBe("computer");
    expect(classifyToolCategory("nous_computer_flow")).toBe("computer");
    expect(isToolCallMutating({ name: "computer.flow_run" })).toBe(true);
    expect(isToolCallMutating({ name: "computer.flow_compile" })).toBe(true);
    expect(isToolCallMutating({ name: "nous_computer_flow" })).toBe(true);

    // Zero node:* imports in Layer 0 packages/protocol/src/desktop-cua.ts
    const desktopCuaSrc = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "desktop-cua.ts"),
      "utf8",
    );
    expect(desktopCuaSrc).not.toMatch(/from\s+["']node:/);
  });

  it("validates steer strategy, cancel_redirect mode, HTTP steer request schema, and supportsSteer capability fallbacks", async () => {
    const proto = await import("./index.js");

    // SessionSteerParamsSchema defaults strategy to "auto" and accepts "interrupt" | "followup"
    const defaultRpc = proto.SessionSteerParamsSchema.parse({
      sessionId: "sess_1",
      runId: "run_1",
      generation: 1,
      text: "Check unit tests",
    });
    expect(defaultRpc.strategy).toBe("auto");

    const interruptRpc = proto.SessionSteerParamsSchema.parse({
      sessionId: "sess_1",
      runId: "run_1",
      generation: 1,
      steerId: "str_abc",
      text: "Switch to fix build",
      strategy: "interrupt",
    });
    expect(interruptRpc.strategy).toBe("interrupt");

    expect(() =>
      proto.SessionSteerParamsSchema.parse({
        sessionId: "sess_1",
        runId: "run_1",
        generation: 1,
        text: "Bad strategy",
        strategy: "force_kill",
      }),
    ).toThrow();

    // HTTP SessionSteerRequestSchema allows upgrading by steerId with strategy="interrupt"
    const upgradeReq = proto.SessionSteerRequestSchema.parse({
      steerId: "str_abc",
      strategy: "interrupt",
    });
    expect(upgradeReq.steerId).toBe("str_abc");
    expect(upgradeReq.strategy).toBe("interrupt");

    // SteerConsumedEventSchema supports cancel_redirect alongside native_steer and prompt_followup
    const consumed = proto.SteerConsumedEventSchema.parse({
      type: "steer_consumed",
      steerId: "str_abc",
      mode: "cancel_redirect",
      consumedAt: Date.now(),
    });
    expect(consumed.mode).toBe("cancel_redirect");

    // NativeMetaEventSchema & fallback ProviderNativeCapabilitiesSnapshot surface honest supportsSteer
    const metaEvt = proto.NativeMetaEventSchema.parse({
      type: "native_meta",
      provider: "codex-acp",
      supportsSteer: false,
      updatedAt: Date.now(),
    });
    expect(metaEvt.supportsSteer).toBe(false);

    expect(proto.getBuiltinProviderNativeCapabilitiesFallback("pi-acp")?.supportsSteer).toBe(true);
    expect(proto.getBuiltinProviderNativeCapabilitiesFallback("agy-acp")?.supportsSteer).toBe(false);
    expect(proto.getBuiltinProviderNativeCapabilitiesFallback("claude-acp")?.supportsSteer).toBe(false);
    expect(proto.getBuiltinProviderNativeCapabilitiesFallback("codex-acp")?.supportsSteer).toBe(false);
  });
});
