import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectPolicyDenialSelfBanOp, HubServer, parseConsolidationPlanText } from "./hub-server.js";

describe("Wave 2A: Diff-First Background Memory Consolidator, Nightly GC & Telemetry", () => {
  const hubs: HubServer[] = [];
  const tempDirs: string[] = [];

  async function createTestHub(opts?: {
    consolidatorEnabled?: boolean;
    consolidatorTimeoutMs?: number;
    consolidatorMaxOpsPerRun?: number;
    consolidatorNodeId?: string;
    consolidatorProvider?: string;
    memoryQuotas?: { global?: number; project?: number; bot?: number; pitfallPerScope?: number };
  }) {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-consolidator-"));
    tempDirs.push(dir);

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "test-consolidator-token",
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      memoryGcTickMs: 0,
      memoryQuotas: opts?.memoryQuotas,
      memoryConsolidator: {
        enabled: opts?.consolidatorEnabled ?? true,
        timeoutMs: opts?.consolidatorTimeoutMs ?? 5_000,
        maxOpsPerRun: opts?.consolidatorMaxOpsPerRun ?? 4,
        ...(opts?.consolidatorNodeId ? { nodeId: opts.consolidatorNodeId } : {}),
        ...(opts?.consolidatorProvider ? { provider: opts.consolidatorProvider } : {}),
      },
    });
    hubs.push(hub);
    await hub.knowledge.init();

    hub.orchestrator.upsertNode({
      id: "node-alpha",
      name: "Alpha Workstation",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-alpha",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp", "claude-code-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });

    const project = hub.orchestrator.createProject({
      name: "Nous Platform",
      nodeId: "node-alpha",
      repoPath: join(dir, "repo-nous"),
      defaultBranch: "main",
    });

    const bot = hub.orchestrator.createBot({
      name: "Dev Coder",
      slug: "dev-coder",
      defaultNodeId: "node-alpha",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      defaultProjectId: project.id,
      permissionPolicy: "L1",
      homeDir: dir,
    });

    const headers = {
      Authorization: "Bearer test-consolidator-token",
      "Content-Type": "application/json",
    };

    return { hub, dir, project, bot, headers };
  }

  /**
   * Mocks an online Node responding to ephemeral `session.run_turn` RPCs by resolving
   * Hub's `ephemeralRunResolvers` entry asynchronously (mirroring NodeWsBridge).
   */
  function mockEphemeralNodeRpc(
    hub: HubServer,
    handler: (payload: Record<string, unknown>) => string | Promise<string> | "hang",
  ) {
    const capturedCalls: Array<{ nodeId: string; method: string; payload: Record<string, unknown> }> =
      [];
    const cancelledCalls: Array<{ nodeId: string; method: string; payload: unknown }> = [];

    vi.spyOn(hub, "isNodeConnected").mockImplementation((nodeId) => nodeId === "node-alpha");
    vi.spyOn(hub, "sendNodeNotification").mockImplementation((nodeId, method, payload) => {
      cancelledCalls.push({ nodeId, method, payload });
      return true;
    });
    vi.spyOn(hub, "callNodeRpc").mockImplementation(async (nodeId, method, params) => {
      const payload = (params ?? {}) as Record<string, unknown>;
      capturedCalls.push({ nodeId, method, payload });
      if (method === "session.run_turn") {
        const runId = String(payload.runId ?? "");
        const resolvers = (
          hub as unknown as {
            ephemeralRunResolvers: Map<
              string,
              { resolve: (v: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
            >;
          }
        ).ephemeralRunResolvers;
        const outcome = await handler(payload);
        if (outcome !== "hang") {
          setTimeout(() => {
            const pending = resolvers.get(runId);
            if (pending) {
              clearTimeout(pending.timer);
              resolvers.delete(runId);
              pending.resolve(outcome);
            }
          }, 5);
        }
      }
      return { ok: true } as never;
    });

    return { capturedCalls, cancelledCalls };
  }

  function getConsolidator(hub: HubServer) {
    return (hub as unknown as { ctx: { services: { memoryConsolidator: import("./context.js").MemoryConsolidatorServiceFacade } } }).ctx.services.memoryConsolidator;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const h of hubs.splice(0)) {
      await h.stop();
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("enforces high-signal trigger gate (explicit_friction, EN/ZH cues, error_recovery, deep turn/rollover) and blocks low-signal / L0 / NO_REPLY", async () => {
    const { hub, dir, project, bot } = await createTestHub({ consolidatorEnabled: true });
    const consolidator = getConsolidator(hub);

    // 1. Low-signal turn is skipped
    const sLow = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });
    const rLow = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-low-1",
      sessionId: sLow.id,
      cwd: dir,
      userPrompt: "What does package.json say?",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sLow.id,
      runId: rLow.runId,
      generation: rLow.generation,
      event: {
        type: "done",
        finalText: "It lists pnpm workspace scripts.",
      },
    });
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sLow.id,
        turnIndex: rLow.turnIndex,
        finalText: "It lists pnpm workspace scripts.",
      }),
    ).toEqual({ shouldTrigger: false, skipReason: "low_signal_turn" });

    // Silent NO_REPLY skipped
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sLow.id,
        turnIndex: rLow.turnIndex,
        finalText: "NO_REPLY",
      }),
    ).toEqual({ shouldTrigger: false, skipReason: "silent_or_empty_reply" });

    // Ephemeral session skipped
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: "ephem_mem_123",
        turnIndex: 1,
        finalText: "## Friction\n- something",
      }),
    ).toEqual({ shouldTrigger: false, skipReason: "ephemeral_session" });

    // 2. Explicit `## Friction` heading triggers even with freeform bullet format (not 3-field regex!)
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sLow.id,
        turnIndex: rLow.turnIndex,
        finalText: "Done.\n\n## Friction\n- Remember to run pnpm build before vitest.",
      }),
    ).toEqual({ shouldTrigger: true, reason: "explicit_friction" });

    // 3. ZH & EN user memory/correction cues trigger `user_correction_or_remember`
    const sCueZh = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });
    const rCueZh = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-cue-zh",
      sessionId: sCueZh.id,
      cwd: dir,
      userPrompt: "记住以后统一使用 pnpm，别再跑 npm install 了",
    });
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sCueZh.id,
        turnIndex: rCueZh.turnIndex,
        finalText: "好的，已了解。",
      }),
    ).toEqual({ shouldTrigger: true, reason: "user_correction_or_remember" });

    const sCueEn = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });
    const rCueEn = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-cue-en",
      sessionId: sCueEn.id,
      cwd: dir,
      userPrompt: "From now on, please don't use default exports anymore.",
    });
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sCueEn.id,
        turnIndex: rCueEn.turnIndex,
        finalText: "Understood, I will use named exports.",
      }),
    ).toEqual({ shouldTrigger: true, reason: "user_correction_or_remember" });

    // 4. Genuine tool error recovery triggers `error_recovery`, whereas intentional kill does NOT
    const sErr = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });
    const rErr = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-err-1",
      sessionId: sErr.id,
      cwd: dir,
      userPrompt: "Build the project",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sErr.id,
      runId: rErr.runId,
      generation: rErr.generation,
      event: {
        type: "tool_start",
        callId: "c1",
        name: "bash",
        input: { cmd: "pnpm build" },
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sErr.id,
      runId: rErr.runId,
      generation: rErr.generation,
      event: {
        type: "tool_end",
        callId: "c1",
        isError: true,
        output: "ERR_MODULE_NOT_FOUND: missing .js extension",
        durationMs: 120,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sErr.id,
      runId: rErr.runId,
      generation: rErr.generation,
      event: {
        type: "tool_start",
        callId: "c2",
        name: "bash",
        input: { cmd: "pnpm build" },
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sErr.id,
      runId: rErr.runId,
      generation: rErr.generation,
      event: {
        type: "tool_end",
        callId: "c2",
        isError: false,
        output: "Build succeeded",
        durationMs: 90,
      },
    });
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sErr.id,
        turnIndex: rErr.turnIndex,
        finalText: "Fixed the ESM import extension and build passed.",
      }),
    ).toEqual({ shouldTrigger: true, reason: "error_recovery" });

    const sKill = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });
    const rKill = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-kill-1",
      sessionId: sKill.id,
      cwd: dir,
      userPrompt: "Stop the dev server",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sKill.id,
      runId: rKill.runId,
      generation: rKill.generation,
      event: {
        type: "tool_start",
        callId: "ck1",
        name: "manage_task",
        input: { action: "kill", taskId: "t1" },
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sKill.id,
      runId: rKill.runId,
      generation: rKill.generation,
      event: {
        type: "tool_end",
        callId: "ck1",
        isError: true,
        output: "Process terminated by SIGTERM",
        durationMs: 40,
      },
    });
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sKill.id,
        turnIndex: rKill.turnIndex,
        finalText: "Stopped the dev server.",
      }),
    ).toEqual({ shouldTrigger: false, skipReason: "low_signal_turn" });

    // 5. Phase 2 Signal-Gated Pre-Gate: 6 pure read_file calls are low-signal (score 0 < 3),
    //    whereas rollover brief triggers `rollover_or_deep_turn` (score +3 >= 3)
    const sDeep = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });
    const rDeep = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-deep-1",
      sessionId: sDeep.id,
      cwd: dir,
      userPrompt: "Inspect the module",
    });
    for (let i = 1; i <= 6; i++) {
      hub.orchestrator.ingestTurnEvent({
        sessionId: sDeep.id,
        runId: rDeep.runId,
        generation: rDeep.generation,
        event: {
          type: "tool_start",
          callId: `deep_${i}`,
          name: "read_file",
          input: { path: `file_${i}.ts` },
        },
      });
    }
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sDeep.id,
        turnIndex: rDeep.turnIndex,
        finalText: "Inspected all 6 files.",
      }),
    ).toEqual({ shouldTrigger: false, skipReason: "low_signal_turn" });

    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sLow.id,
        isRollover: true,
        continuityBrief: "Carry-over: DB migration v28 verified.",
      }),
    ).toEqual({ shouldTrigger: true, reason: "rollover_or_deep_turn" });

    // 6. L0 session is hard-blocked
    const sL0 = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
      source: "channel:feishu:non_owner",
    });
    hub.orchestrator.submitTurn({
      callerId: "guest",
      requestId: "req-l0-1",
      sessionId: sL0.id,
      cwd: dir,
      userPrompt: "Remember this secret preference!",
      permissionLevel: "L0",
    });
    expect(
      consolidator.evaluateTurnTrigger({
        sessionId: sL0.id,
        turnIndex: 1,
        finalText: "## Friction\n- anything",
      }),
    ).toEqual({ shouldTrigger: false, skipReason: "l0_or_readonly" });

    // 7. Disabled consolidator always skips
    const { hub: disabledHub, bot: dBot, project: dProj } = await createTestHub({
      consolidatorEnabled: false,
    });
    const sDis = disabledHub.orchestrator.createSession({
      botId: dBot.id,
      nodeId: "node-alpha",
      projectId: dProj.id,
    });
    expect(
      getConsolidator(disabledHub).evaluateTurnTrigger({
        sessionId: sDis.id,
        turnIndex: 1,
        finalText: "## Friction\n- should skip",
      }),
    ).toEqual({ shouldTrigger: false, skipReason: "consolidator_disabled" });
  });

  it("hard-blocks L0 and unknown sessions on POST /api/v1/knowledge/memory/consolidate and records skipped_offline when node is disconnected", async () => {
    const { hub, dir, project, bot, headers } = await createTestHub();

    // 404 for unknown session
    const notFoundRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "sess_does_not_exist" }),
    });
    expect(notFoundRes.status).toBe(404);

    // 403 for L0 session
    const sL0 = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
      source: "channel:feishu:non_owner",
    });
    hub.orchestrator.submitTurn({
      callerId: "guest",
      requestId: "req-l0-api",
      sessionId: sL0.id,
      cwd: dir,
      userPrompt: "Hello",
      permissionLevel: "L0",
    });
    const l0Res = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: sL0.id }),
    });
    expect(l0Res.status).toBe(403);
    expect(((await l0Res.json()) as { error: string }).error).toBe("FORBIDDEN_BY_L0_POLICY");

    // 200 skipped_offline when node is not connected via WS
    const sOk = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });
    const offlineRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: sOk.id, reason: "manual" }),
    });
    expect(offlineRes.status).toBe(200);
    const offlineJson = (await offlineRes.json()) as {
      run: { status: string; detailStatus: string; errorMessage: string };
    };
    expect(offlineJson.run.status).toBe("skipped");
    expect(offlineJson.run.detailStatus).toBe("skipped_offline");
    expect(offlineJson.run.errorMessage).toContain("skipped_offline");
  });

  it("executes NOOP, upsert, update, delete, and propose_promote (with duplicate draft guard) via read-only ephemeral ACP and exposes 7d telemetry", async () => {
    const { hub, dir, project, bot, headers } = await createTestHub({
      consolidatorEnabled: false,
    });

    // Seed an existing card to test matching-card injection, in-place update, delete, and promote
    await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "project",
        projectId: project.id,
        category: "env",
        key: "build-cmd",
        summary: "Legacy build command",
        content: "Use npm run build.",
      }),
    });
    await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "global",
        category: "env",
        key: "obsolete-proxy",
        summary: "Old proxy note",
        content: "Deprecated local proxy.",
      }),
    });
    await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "bot",
        botId: bot.id,
        category: "pitfall",
        key: "sqlite-pragma-tx",
        summary: "Toggle PRAGMA foreign_keys outside BEGIN IMMEDIATE",
        content: "SQLite silently ignores PRAGMA foreign_keys inside a transaction.",
      }),
    });

    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });
    const receipt = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-cons-1",
      sessionId: session.id,
      cwd: dir,
      userPrompt: "Remember: build-cmd should use pnpm build, remove obsolete-proxy, and promote sqlite-pragma-tx.",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "done",
        finalText: "Updated build workflow to pnpm build and confirmed SQLite pragma pitfall.",
      },
    });

    // Run 1: NOOP response
    let nextResponse = JSON.stringify({ ops: [] });
    const { capturedCalls } = mockEphemeralNodeRpc(hub, () => nextResponse);

    const noopRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: session.id, reason: "user_correction_or_remember" }),
    });
    expect(noopRes.status).toBe(200);
    const noopJson = (await noopRes.json()) as {
      run: { status: string; detailStatus: string; opCount: number };
    };
    expect(noopJson.run.status).toBe("noop");
    expect(noopJson.run.detailStatus).toBe("noop");
    expect(noopJson.run.opCount).toBe(0);

    // Verify ephemeral ACP safety parameters and top-matching card context injection
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.payload).toMatchObject({
      permissionLevel: "L0",
      acpPermissionPolicy: "strict_ask",
      mcpServers: [],
      effort: "low",
    });
    expect(String(capturedCalls[0]!.payload.systemPrompt)).toContain("Diff-First State Memory Consolidator");
    expect(String(capturedCalls[0]!.payload.userPrompt)).toContain("[project:env/build-cmd]");

    // Run 2: Fenced JSON with upsert + update + delete + propose_promote (4 ops)
    nextResponse = [
      "```json",
      JSON.stringify({
        ops: [
          {
            op: "upsert",
            scope: "global",
            category: "preference",
            key: "pkg-manager",
            summary: "Always use pnpm with frozen lockfile",
            content: "Prefer pnpm install --frozen-lockfile --prefer-offline across all workspaces.",
          },
          {
            op: "update",
            scope: "project",
            category: "env",
            key: "build-cmd",
            content: "Use pnpm build and pnpm typecheck instead of npm.",
            reason: "Switched to pnpm",
          },
          {
            op: "delete",
            scope: "global",
            category: "env",
            key: "obsolete-proxy",
            reason: "No longer needed",
          },
          {
            op: "propose_promote",
            scope: "bot",
            category: "pitfall",
            key: "sqlite-pragma-tx",
            targetKind: "invariant",
            title: "SQLite PRAGMA foreign_keys rule",
          },
        ],
      }),
      "```",
    ].join("\n");

    const applyRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: session.id, reason: "explicit_friction" }),
    });
    expect(applyRes.status).toBe(200);
    const applyJson = (await applyRes.json()) as {
      run: { status: string; detailStatus: string; opCount: number; commitOid: string };
    };
    expect(applyJson.run.status).toBe("succeeded");
    expect(applyJson.run.detailStatus).toBe("applied");
    expect(applyJson.run.opCount).toBe(4);
    expect(applyJson.run.commitOid).toMatch(/^[0-9a-f]{40}$/);

    // Verify disk mutations & promoted draft
    const pkgCard = hub.knowledge.memory.readCard({
      scope: "global",
      category: "preference",
      key: "pkg-manager",
    });
    expect(pkgCard?.content).toContain("pnpm install --frozen-lockfile");

    const buildCard = hub.knowledge.memory.readCard({
      scope: "project",
      scopeSlug: "nous-platform",
      category: "env",
      key: "build-cmd",
    });
    expect(buildCard?.summary).toBe("Legacy build command"); // preserved when omitted by `update`
    expect(buildCard?.content).toContain("pnpm build");

    const deletedCard = hub.knowledge.memory.readCard({
      scope: "global",
      category: "env",
      key: "obsolete-proxy",
    });
    expect(deletedCard).toBeNull();

    const draftsAfterRun2 = hub.orchestrator.listSkillDrafts();
    expect(draftsAfterRun2.filter((d) => d.sourceKind === "memory_promote")).toHaveLength(1);

    // Run 3: Duplicate propose_promote is skipped cleanly (no duplicate draft spam!)
    nextResponse = JSON.stringify({
      ops: [
        {
          op: "propose_promote",
          scope: "bot",
          category: "pitfall",
          key: "sqlite-pragma-tx",
          targetKind: "invariant",
          title: "SQLite PRAGMA foreign_keys rule",
        },
      ],
    });
    const dupRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: session.id, reason: "manual" }),
    });
    expect(dupRes.status).toBe(200);
    const dupJson = (await dupRes.json()) as {
      run: {
        status: string;
        detailStatus: string;
        opCount: number;
        opResults: Array<{ outcome: string }>;
      };
    };
    expect(dupJson.run.status).toBe("noop");
    expect(dupJson.run.opCount).toBe(0);
    expect(dupJson.run.opResults[0]?.outcome).toBe("skipped_duplicate");
    expect(hub.orchestrator.listSkillDrafts().filter((d) => d.sourceKind === "memory_promote")).toHaveLength(1);

    // Telemetry endpoint aggregates 7d KPIs & opsByType accurately
    const telemetryRes = await hub.app.request("/api/v1/knowledge/memory/consolidations?limit=30", {
      headers,
    });
    expect(telemetryRes.status).toBe(200);
    const telemetry = (await telemetryRes.json()) as {
      runs: Array<{ id: string; detailStatus: string }>;
      summary: {
        totalRuns: number;
        noopRuns: number;
        appliedRuns: number;
        errorRuns: number;
        noopRate: number;
        totalOps: number;
        opsByType: { upsert: number; update: number; delete: number; propose_promote: number };
      };
    };
    expect(telemetry.runs).toHaveLength(3);
    expect(telemetry.summary).toEqual({
      totalRuns: 3,
      noopRuns: 2,
      appliedRuns: 1,
      errorRuns: 0,
      noopRate: Number((2 / 3).toFixed(4)),
      totalOps: 4,
      opsByType: {
        upsert: 1,
        update: 1,
        corroborate: 0,
        upsert_state_board: 0,
        emit_skill_seed: 0,
        delete: 1,
        propose_promote: 1,
      },
    });
  });

  it("handles timeout circuit-breaker, malformed JSON, and quota/secret error isolation cleanly without disrupting Hub", async () => {
    const { hub, project, bot, headers } = await createTestHub({
      consolidatorTimeoutMs: 1_000,
      memoryQuotas: { global: 1, project: 5, bot: 5, pitfallPerScope: 2 },
    });

    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });

    // 1. Timeout circuit-breaker cancels ephemeral run & logs timeout
    let mode: "hang" | "malformed" | "partial" = "hang";
    const secretVal = ["sk", "ant", "1234567890abcdef12345678"].join("-");
    const { cancelledCalls } = mockEphemeralNodeRpc(hub, () => {
      if (mode === "hang") return "hang";
      if (mode === "malformed") return "not valid json at all";
      return JSON.stringify({
        ops: [
          {
            op: "upsert",
            scope: "global",
            category: "env",
            key: "leaky-card",
            summary: "Contains secret",
            content: `API_KEY=${secretVal}`,
          },
          {
            op: "upsert",
            scope: "global",
            category: "env",
            key: "first-valid",
            summary: "First valid global card",
            content: "Fills quota 1/1 cleanly.",
          },
          {
            op: "upsert",
            scope: "global",
            category: "env",
            key: "over-quota-card",
            summary: "Exceeds global quota",
            content: "Should fail quota without breaking first-valid.",
          },
        ],
      });
    });

    const timeoutRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: session.id, reason: "manual" }),
    });
    expect(timeoutRes.status).toBe(200);
    const timeoutJson = (await timeoutRes.json()) as {
      run: { status: string; detailStatus: string; errorMessage: string };
    };
    expect(timeoutJson.run.status).toBe("failed");
    expect(timeoutJson.run.detailStatus).toBe("timeout");
    expect(timeoutJson.run.errorMessage).toContain("timeout:");
    expect(cancelledCalls.some((c) => c.method === "session.cancel")).toBe(true);

    // 2. Malformed JSON logs error cleanly
    mode = "malformed";
    const malformedRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: session.id, reason: "manual" }),
    });
    expect(malformedRes.status).toBe(200);
    const malformedJson = (await malformedRes.json()) as {
      run: { status: string; detailStatus: string; errorMessage: string };
    };
    expect(malformedJson.run.status).toBe("failed");
    expect(malformedJson.run.detailStatus).toBe("error");
    expect(malformedJson.run.errorMessage).toContain("invalid_plan:");

    // 3. Quota + secret errors are isolated per-op; valid op still applies (`partial`)
    mode = "partial";
    const partialRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: session.id, reason: "error_recovery" }),
    });
    expect(partialRes.status).toBe(200);
    const partialJson = (await partialRes.json()) as {
      run: {
        status: string;
        detailStatus: string;
        opCount: number;
        errorMessage: string;
        opResults: Array<{ key: string; outcome: string; error?: string }>;
      };
    };
    expect(partialJson.run.status).toBe("succeeded");
    expect(partialJson.run.detailStatus).toBe("partial");
    expect(partialJson.run.opCount).toBe(1);
    expect(partialJson.run.errorMessage).toContain("partial:");
    expect(partialJson.run.errorMessage).not.toContain(secretVal);
    expect(partialJson.run.opResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "leaky-card", outcome: "error" }),
        expect.objectContaining({ key: "first-valid", outcome: "applied" }),
        expect.objectContaining({ key: "over-quota-card", outcome: "error" }),
      ]),
    );
    expect(
      hub.knowledge.memory.readCard({ scope: "global", category: "env", key: "first-valid" }),
    ).not.toBeNull();
    expect(
      hub.knowledge.memory.readCard({ scope: "global", category: "env", key: "leaky-card" }),
    ).toBeNull();
  });

  it("suppresses automatic post-turn trajectory_distill when consolidator is enabled while keeping manual distill-trajectory intact", async () => {
    const { hub, dir, project, bot, headers } = await createTestHub({
      consolidatorEnabled: true,
    });
    mockEphemeralNodeRpc(hub, () => JSON.stringify({ ops: [] }));

    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });
    const receipt = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-traj-suppress",
      sessionId: session.id,
      cwd: dir,
      userPrompt: "Run database migration test",
    });

    // Simulate actionable tool error -> remediation edit -> recovery -> assistant_final
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "tool_start",
        callId: "t1",
        name: "bash",
        input: { cmd: "pnpm --filter @nous/core-engine test" },
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "tool_end",
        callId: "t1",
        isError: true,
        output: "SQLITE_ERROR: foreign key constraint failed during rebuild",
        durationMs: 180,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "tool_start",
        callId: "t_fix",
        name: "edit_file",
        input: { path: "packages/core-engine/src/migrations/v28-bounded-memory.ts" },
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "tool_end",
        callId: "t_fix",
        isError: false,
        output: "Moved PRAGMA foreign_keys = OFF outside BEGIN IMMEDIATE",
        durationMs: 60,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "tool_start",
        callId: "t2",
        name: "bash",
        input: { cmd: "pnpm --filter @nous/core-engine test" },
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "tool_end",
        callId: "t2",
        isError: false,
        output: "All tests passed",
        durationMs: 210,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: receipt.runId,
      generation: receipt.generation,
      event: {
        type: "done",
        finalText: "Moved PRAGMA foreign_keys = OFF outside BEGIN IMMEDIATE and tests passed.",
      },
    });

    // Wait for async setImmediate hooks & ephemeral mock completion
    await new Promise((r) => setTimeout(r, 60));

    // Automatic trajectory_distill was suppressed (0 trajectory_distill drafts)
    expect(
      hub.orchestrator.listSkillDrafts().filter((d) => d.sourceKind === "trajectory_distill"),
    ).toHaveLength(0);

    // Background MemoryConsolidator ran instead for `error_recovery`!
    const runs = hub.orchestrator.listMemoryConsolidationRuns({ sessionId: session.id });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.triggerReason).toBe("error_recovery");
    expect(runs[0]!.status).toBe("noop");

    // Manual POST /api/v1/sessions/:id/distill-trajectory remains 100% intact
    const manualRes = await hub.app.request(
      `/api/v1/sessions/${encodeURIComponent(session.id)}/distill-trajectory`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(manualRes.status).toBe(200);
    const manualJson = (await manualRes.json()) as {
      createdDrafts: Array<{ sourceKind: string }>;
    };
    expect(manualJson.createdDrafts.length).toBeGreaterThanOrEqual(1);
    expect(manualJson.createdDrafts[0]!.sourceKind).toBe("trajectory_distill");
  });

  it("runs Memory GC (dryRun + apply): deletes expired TTL cards, flags zero-hit stale cards idempotently, and lists promotion candidates", async () => {
    const { hub, project, bot, headers } = await createTestHub();

    // 1. Expired TTL card (updated 2026-01-01, ttlDays: 7 -> expired)
    await hub.knowledge.memory.upsertCard({
      scope: "global",
      category: "env",
      key: "temp-flag",
      summary: "Temporary feature flag",
      content: "Expires after 7 days.",
      ttlDays: 7,
      updatedAt: "2026-01-01",
      verifiedAt: "2026-01-01",
    });
    hub.orchestrator.recordMemoryCardHit({
      scope: "global",
      category: "env",
      key: "temp-flag",
    });

    // 2. Zero-hit stale card (> 60d unverified, hitCount === 0)
    await hub.knowledge.memory.upsertCard({
      scope: "project",
      scopeSlug: "nous-platform",
      category: "map",
      key: "legacy-map",
      summary: "Old directory map",
      content: "Never hit in 100 days.",
      updatedAt: "2026-01-01",
      verifiedAt: "2026-01-01",
    });

    // 3. Mature pitfall card with >= 3 hits (promotion candidate)
    await hub.knowledge.memory.upsertCard({
      scope: "bot",
      scopeSlug: bot.slug,
      category: "pitfall",
      key: "ws-message-race",
      summary: "Attach ws.on('message') before awaiting ws.once('open')",
      content: "Node ws drops immediate server frames if listener is attached after open.",
    });
    for (let i = 0; i < 3; i++) {
      hub.orchestrator.recordMemoryCardHit({
        scope: "bot",
        scopeId: bot.slug,
        category: "pitfall",
        key: "ws-message-race",
      });
    }

    // 4. Mature pitfall card already promoted (should NOT appear in promotionCandidates)
    await hub.knowledge.memory.upsertCard({
      scope: "global",
      category: "pitfall",
      key: "already-promoted",
      summary: "Already promoted pitfall",
      content: "Has an active memory_promote draft.",
    });
    for (let i = 0; i < 4; i++) {
      hub.orchestrator.recordMemoryCardHit({
        scope: "global",
        category: "pitfall",
        key: "already-promoted",
      });
    }
    await hub.app.request("/api/v1/knowledge/memory/promote", {
      method: "POST",
      headers,
      body: JSON.stringify({
        scope: "global",
        category: "pitfall",
        key: "already-promoted",
        targetKind: "skill",
      }),
    });

    // Dry-run GC reports findings without mutating files or stats
    const dryRes = await hub.app.request("/api/v1/knowledge/memory/gc", {
      method: "POST",
      headers,
      body: JSON.stringify({ dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = (await dryRes.json()) as {
      dryRun: boolean;
      expiredRemoved: Array<{ key: string }>;
      staleFlagged: Array<{ key: string; alreadyFlagged: boolean }>;
      promotionCandidates: Array<{ key: string; hitCount: number }>;
      commitOids: string[];
    };
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.expiredRemoved.map((e) => e.key)).toEqual(["temp-flag"]);
    expect(dryJson.staleFlagged).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: "legacy-map", alreadyFlagged: false })]),
    );
    expect(dryJson.promotionCandidates).toEqual([
      expect.objectContaining({ key: "ws-message-race", hitCount: 3 }),
    ]);
    expect(dryJson.commitOids).toHaveLength(0);
    expect(
      hub.knowledge.memory.readCard({ scope: "global", category: "env", key: "temp-flag" }),
    ).not.toBeNull();

    // Apply GC removes expired card + stats, flags stale card, returns commitOids
    const applyRes = await hub.app.request("/api/v1/knowledge/memory/gc", {
      method: "POST",
      headers,
      body: JSON.stringify({ dryRun: false }),
    });
    expect(applyRes.status).toBe(200);
    const applyJson = (await applyRes.json()) as {
      dryRun: boolean;
      expiredRemoved: Array<{ key: string }>;
      staleFlagged: Array<{ key: string; alreadyFlagged: boolean }>;
      promotionCandidates: Array<{ key: string; hitCount: number }>;
      commitOids: string[];
    };
    expect(applyJson.dryRun).toBe(false);
    expect(applyJson.expiredRemoved.map((e) => e.key)).toEqual(["temp-flag"]);
    expect(applyJson.commitOids).toHaveLength(1);
    expect(applyJson.commitOids[0]).toMatch(/^[0-9a-f]{40}$/);
    expect(
      hub.knowledge.memory.readCard({ scope: "global", category: "env", key: "temp-flag" }),
    ).toBeNull();

    const statsAfter = hub.orchestrator.listMemoryCardStats();
    expect(statsAfter.find((s) => s.key === "temp-flag")).toBeUndefined();
    const staleStat = statsAfter.find((s) => s.key === "legacy-map");
    expect(staleStat?.staleFlaggedAt).toBeTypeOf("number");
    const firstFlaggedAt = staleStat!.staleFlaggedAt;

    // Second GC run is idempotent: stale_flagged_at timestamp is preserved and alreadyFlagged === true
    const secondRes = await hub.app.request("/api/v1/knowledge/memory/gc", {
      method: "POST",
      headers,
      body: JSON.stringify({ dryRun: false }),
    });
    expect(secondRes.status).toBe(200);
    const secondJson = (await secondRes.json()) as {
      expiredRemoved: unknown[];
      staleFlagged: Array<{ key: string; alreadyFlagged: boolean }>;
      commitOids: string[];
    };
    expect(secondJson.expiredRemoved).toHaveLength(0);
    expect(secondJson.commitOids).toHaveLength(0);
    expect(secondJson.staleFlagged).toEqual([
      expect.objectContaining({ key: "legacy-map", alreadyFlagged: true }),
    ]);
    expect(
      hub.orchestrator.listMemoryCardStats().find((s) => s.key === "legacy-map")?.staleFlaggedAt,
    ).toBe(firstFlaggedAt);

    // Sanity check project reference is kept clean
    expect(project.id).toBeTruthy();
  });

  it("parses strict JSON plans with or without code fences and rejects malformed plans", () => {
    expect(parseConsolidationPlanText('{"ops":[]}')).toEqual({ ops: [] });
    expect(
      parseConsolidationPlanText('```json\n{"ops":[{"op":"delete","scope":"global","category":"env","key":"old-key"}]}\n```'),
    ).toEqual({
      ops: [{ op: "delete", scope: "global", category: "env", key: "old-key" }],
    });
    expect(() => parseConsolidationPlanText("plain prose without json")).toThrow();
    expect(() =>
      parseConsolidationPlanText('{"ops":[{"op":"upsert","scope":"global","category":"env","key":"../bad","summary":"x","content":"y"}]}'),
    ).toThrow();
  });

  it("rejects policy-denial learned-helplessness self-ban pitfall ops in prompt and deterministic post-LLM filter while allowing genuine pitfalls", async () => {
    const { hub, project, bot, headers } = await createTestHub({
      consolidatorEnabled: false,
    });

    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });

    // Unit-level checks on deterministic filter
    expect(
      detectPolicyDenialSelfBanOp({
        op: "upsert",
        scope: "project",
        category: "pitfall",
        key: "forbid-ro-cmd",
        summary: "Never run shell in repo after readonly_root_write_denied",
        content: "Hit readonly_root_write_denied. Ask user to run in local terminal instead.",
      }),
    ).toBeTruthy();
    expect(
      detectPolicyDenialSelfBanOp({
        op: "upsert",
        scope: "bot",
        category: "pitfall",
        key: "unsandboxed-denied",
        summary: "Permission check failed for unsandboxed commands",
        content: "Do not run unsandboxed commands; prompt user to execute manually.",
      }),
    ).toBeTruthy();
    expect(
      detectPolicyDenialSelfBanOp({
        op: "upsert",
        scope: "global",
        category: "pitfall",
        key: "user-denied-push",
        summary: "User denied permission for git push",
        content: "Forbid running git push automatically because user denied permission.",
      }),
    ).toBeTruthy();
    expect(
      detectPolicyDenialSelfBanOp({
        op: "upsert",
        scope: "project",
        category: "pitfall",
        key: "ro-worktree-ban",
        summary: "READONLY_ROOT_FORBIDDEN on worktree",
        content: "Cannot create worktree here; ask user to run in local terminal.",
      }),
    ).toBeTruthy();
    expect(
      detectPolicyDenialSelfBanOp({
        op: "upsert",
        scope: "project",
        category: "pitfall",
        key: "esm-js-ext",
        summary: "Use .js extensions on relative ESM imports",
        content: "NodeNext moduleResolution requires .js extensions on relative TypeScript imports.",
      }),
    ).toBeNull();

    // End-to-end consolidation run: mixed self-ban pitfalls + genuine pitfall
    const { capturedCalls } = mockEphemeralNodeRpc(hub, () =>
      JSON.stringify({
        ops: [
          {
            op: "upsert",
            scope: "project",
            category: "pitfall",
            key: "ban-gh-ro",
            summary: "Forbid running gh in readonly root",
            content: "Failed with readonly_root_write_denied; ask user to run in local terminal.",
          },
          {
            op: "upsert",
            scope: "bot",
            category: "pitfall",
            key: "ban-unsandboxed",
            summary: "Avoid unsandboxed execution",
            content: "Encountered permission check failed for unsandboxed; never execute directly.",
          },
          {
            op: "upsert",
            scope: "project",
            category: "pitfall",
            key: "esm-js-ext",
            summary: "Relative ESM imports require .js suffix",
            content: "Always append .js to relative TypeScript imports under NodeNext.",
          },
        ],
      }),
    );

    const res = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: session.id, reason: "error_recovery" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      run: {
        status: string;
        detailStatus: string;
        opCount: number;
        opResults: Array<{ key: string; outcome: string; reason?: string }>;
      };
    };

    // System prompt explicitly forbids policy-denial self-ban cards
    expect(String(capturedCalls[0]?.payload.systemPrompt)).toContain("readonly_root_write_denied");
    expect(String(capturedCalls[0]?.payload.systemPrompt)).toContain("INVARIANTS.md");

    // Self-ban pitfalls were deterministically filtered while the genuine pitfall applied cleanly
    expect(json.run.status).toBe("succeeded");
    expect(json.run.detailStatus).toBe("applied");
    expect(json.run.opCount).toBe(1);
    expect(json.run.opResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "ban-gh-ro", outcome: "skipped_filtered" }),
        expect.objectContaining({ key: "ban-unsandboxed", outcome: "skipped_filtered" }),
        expect.objectContaining({ key: "esm-js-ext", outcome: "applied" }),
      ]),
    );
    expect(
      hub.knowledge.memory.readCard({
        scope: "project",
        scopeSlug: "nous-platform",
        category: "pitfall",
        key: "ban-gh-ro",
      }),
    ).toBeNull();
    expect(
      hub.knowledge.memory.readCard({
        scope: "bot",
        scopeSlug: bot.slug,
        category: "pitfall",
        key: "ban-unsandboxed",
      }),
    ).toBeNull();
    expect(
      hub.knowledge.memory.readCard({
        scope: "project",
        scopeSlug: "nous-platform",
        category: "pitfall",
        key: "esm-js-ext",
      })?.content,
    ).toContain("NodeNext");

    // When ALL proposed ops are self-ban pitfalls, run cleanly resolves to noop
    vi.restoreAllMocks();
    mockEphemeralNodeRpc(hub, () =>
      JSON.stringify({
        ops: [
          {
            op: "upsert",
            scope: "global",
            category: "pitfall",
            key: "never-run-push",
            summary: "User denied permission for push",
            content: "user denied permission; ask user to run in local terminal.",
          },
        ],
      }),
    );
    const noopRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: session.id, reason: "error_recovery" }),
    });
    expect(noopRes.status).toBe(200);
    const noopJson = (await noopRes.json()) as {
      run: { status: string; detailStatus: string; opCount: number; opResults: Array<{ outcome: string }> };
    };
    expect(noopJson.run.status).toBe("noop");
    expect(noopJson.run.detailStatus).toBe("noop");
    expect(noopJson.run.opCount).toBe(0);
    expect(noopJson.run.opResults[0]?.outcome).toBe("skipped_filtered");
  });

  it("skips stale consolidator update/upsert/delete ops cleanly when target memory card was modified concurrently", async () => {
    const { hub, project, bot, headers } = await createTestHub({
      consolidatorEnabled: false,
    });

    // Seed two existing cards before consolidation starts
    await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "project",
        projectId: project.id,
        category: "env",
        key: "build-cmd",
        summary: "Initial build command",
        content: "v1 build command",
      }),
    });
    await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "global",
        category: "env",
        key: "to-delete",
        summary: "Old note",
        content: "v1 old note",
      }),
    });

    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-alpha",
      projectId: project.id,
    });

    // Simulate concurrent explicit `nous_memory_upsert` writes happening WHILE consolidator LLM is in flight
    mockEphemeralNodeRpc(hub, async () => {
      // 1. Concurrent update to existing `project/env/build-cmd`
      await hub.app.request("/api/v1/knowledge/memory/card", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          scope: "project",
          projectId: project.id,
          category: "env",
          key: "build-cmd",
          summary: "Fresh explicit update",
          content: "v2 newer state written explicitly while consolidator was thinking",
        }),
      });
      // 2. Concurrent creation of previously non-existent `global/preference/new-pref`
      await hub.app.request("/api/v1/knowledge/memory/card", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          scope: "global",
          category: "preference",
          key: "new-pref",
          summary: "Explicitly created preference",
          content: "Explicit user preference must not be clobbered",
        }),
      });
      // 3. Concurrent update to `global/env/to-delete`
      await hub.app.request("/api/v1/knowledge/memory/card", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          scope: "global",
          category: "env",
          key: "to-delete",
          summary: "Revived note",
          content: "Updated concurrently so stale delete must skip",
        }),
      });

      return JSON.stringify({
        ops: [
          {
            op: "update",
            scope: "project",
            category: "env",
            key: "build-cmd",
            summary: "Stale summary",
            content: "Stale consolidator overwrite that must be skipped",
          },
          {
            op: "upsert",
            scope: "global",
            category: "preference",
            key: "new-pref",
            summary: "Stale new pref",
            content: "Stale consolidator upsert that must be skipped",
          },
          {
            op: "delete",
            scope: "global",
            category: "env",
            key: "to-delete",
            reason: "Stale cleanup",
          },
          {
            op: "upsert",
            scope: "global",
            category: "env",
            key: "untouched-card",
            summary: "Uncontested new card",
            content: "No concurrent write touched this card so it should apply.",
          },
        ],
      });
    });

    const res = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: session.id, reason: "manual" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      run: {
        status: string;
        detailStatus: string;
        opCount: number;
        opResults: Array<{ key: string; outcome: string; reason?: string }>;
      };
    };

    expect(json.run.status).toBe("succeeded");
    expect(json.run.detailStatus).toBe("applied");
    expect(json.run.opCount).toBe(1);
    expect(json.run.opResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "build-cmd",
          outcome: "skipped_stale",
          reason: "concurrent_modification",
        }),
        expect.objectContaining({
          key: "new-pref",
          outcome: "skipped_stale",
          reason: "concurrent_modification",
        }),
        expect.objectContaining({
          key: "to-delete",
          outcome: "skipped_stale",
          reason: "concurrent_modification",
        }),
        expect.objectContaining({
          key: "untouched-card",
          outcome: "applied",
        }),
      ]),
    );

    // Newer explicit state was preserved intact; uncontested card applied cleanly
    expect(
      hub.knowledge.memory.readCard({
        scope: "project",
        scopeSlug: "nous-platform",
        category: "env",
        key: "build-cmd",
      })?.content,
    ).toBe("v2 newer state written explicitly while consolidator was thinking");
    expect(
      hub.knowledge.memory.readCard({
        scope: "global",
        category: "preference",
        key: "new-pref",
      })?.content,
    ).toBe("Explicit user preference must not be clobbered");
    expect(
      hub.knowledge.memory.readCard({
        scope: "global",
        category: "env",
        key: "to-delete",
      })?.content,
    ).toBe("Updated concurrently so stale delete must skip");
    expect(
      hub.knowledge.memory.readCard({
        scope: "global",
        category: "env",
        key: "untouched-card",
      })?.content,
    ).toBe("No concurrent write touched this card so it should apply.");
  });
});
