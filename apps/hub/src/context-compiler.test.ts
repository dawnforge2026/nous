import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractTargetPathsFromPrompt,
  HubServer,
  PRE_RUN_CONTEXT_PACK_MAX_BYTES,
} from "./hub-server.js";

describe("Pre-Run Context Compiler, Path/Stage L4 Memory Auto-Injection & Bot softRolloverSteps", () => {
  const hubs: HubServer[] = [];
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createTestHub(): HubServer {
    const dir = makeTempDir("nous-ctx-compiler-");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-ctx-compiler-token",
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      federationLivenessIntervalMs: 0,
      memoryGcTickMs: 0,
      lifecycleResumeDelayMs: 0,
      quotaBackgroundRefreshIntervalMs: 0,
    });
    hubs.push(hub);
    return hub;
  }

  afterEach(async () => {
    while (hubs.length > 0) {
      const h = hubs.pop()!;
      await h.stop().catch(() => undefined);
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function seedBaseTopology(hub: HubServer) {
    hub.orchestrator.upsertNode({
      id: "node-dev",
      name: "Dev Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-dev",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/tmp/nous-workspace"],
    });

    const project = hub.orchestrator.createProject({
      name: "nous",
      nodeId: "node-dev",
      repoPath: "/tmp/nous-workspace/nous",
      defaultBranch: "main",
    });

    const coordBot = hub.orchestrator.createBot({
      name: "Coordinator",
      defaultNodeId: "node-dev",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultProjectId: project.id,
      permissionPolicy: "L1",
      homeDir: "/tmp/nous-workspace/nous",
    });

    const workerBot = hub.orchestrator.createBot({
      name: "Coder",
      defaultNodeId: "node-dev",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultProjectId: project.id,
      permissionPolicy: "L1",
      homeDir: "/tmp/nous-workspace/nous",
    });

    return { project, coordBot, workerBot };
  }

  it("extracts safe relative target paths from prompts while ignoring URLs and traversal", () => {
    const prompt = [
      "Please update `packages/protocol/src/knowledge.ts` and apps/hub/src/services/context-compiler.ts.",
      "Do not touch https://example.com/foo/bar.ts or ../outside/secret.ts or 2026/12/30.",
      "Also inspect ./apps/web/src/components/InlineVisualCard.tsx!",
    ].join("\n");

    const paths = extractTargetPathsFromPrompt(prompt);
    expect(paths).toContain("packages/protocol/src/knowledge.ts");
    expect(paths).toContain("apps/hub/src/services/context-compiler.ts");
    expect(paths).toContain("apps/web/src/components/InlineVisualCard.tsx");
    expect(paths.some((p) => p.includes("example.com"))).toBe(false);
    expect(paths.some((p) => p.includes(".."))).toBe(false);
    expect(paths.some((p) => p === "2026/12/30")).toBe(false);
  });

  it("prioritizes pathGlobs/stageTags memory cards, increments hitCount, includes contract doc & live worktree git status, enforces <= 3072B cap, and redacts secrets", async () => {
    const hub = createTestHub();
    await hub.knowledge.init();
    const { project, coordBot, workerBot } = seedBaseTopology(hub);

    // Seed L4 memory cards across global, bot, and project scopes
    await hub.knowledge.upsertMemoryCard({
      scope: "global",
      category: "pitfall",
      key: "global-esm-ext",
      summary: "Relative imports under NodeNext must end in .js",
      content: "Always append .js to relative TypeScript imports.",
    });
    await hub.knowledge.upsertMemoryCard({
      scope: "bot",
      scopeSlug: workerBot.slug,
      category: "map",
      key: "dev-stage-guide",
      summary: "Run targeted vitest packages during dev stage",
      content: "Use pnpm --filter <pkg> test instead of full repo test while coding.",
      stageTags: ["dev"],
    });
    await hub.knowledge.upsertMemoryCard({
      scope: "project",
      scopeSlug: "nous",
      category: "pitfall",
      key: "protocol-knowledge-pitfall",
      summary: "Keep memory schemas backward compatible in knowledge.ts",
      content: "Optional fields pathGlobs and stageTags must never break legacy card parsing.",
      pathGlobs: ["packages/protocol/src/knowledge.ts", "packages/protocol/**"],
    });
    await hub.knowledge.upsertMemoryCard({
      scope: "project",
      scopeSlug: "nous",
      category: "map",
      key: "unrelated-ios-map",
      summary: "SwiftUI iOS workspace map",
      content: "iOS lives under apps/ios.",
      pathGlobs: ["apps/ios/**"],
    });

    // Seed Workstream with briefMd + `contract` doc (including a dynamically constructed fake secret to verify redaction)
    const fakeSecret = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    const ws = hub.orchestrator.createWorkstream({
      title: "Context Compiler Ship",
      coordinatorBotId: coordBot.id,
      briefMd: `Goal: ship pre-run context compiler. Accidental token ${fakeSecret} must be redacted.`,
    });
    hub.orchestrator.upsertWorkstreamDoc(ws.id, "contract", {
      title: "API Contract",
      contentMd: `Contract: <context_pack> must stay <= 3072 UTF-8 bytes and never leak ${fakeSecret}.`,
      authorBotId: coordBot.id,
    });

    const childSess = hub.orchestrator.createSession({
      botId: workerBot.id,
      nodeId: "node-dev",
      projectId: project.id,
      workstreamId: ws.id,
      stageTag: "dev",
      contextMode: "standard",
      worktreePath: "/tmp/nous-workspace/wt-ctx",
      branchName: "feat/pre-run-context-compiler",
    });

    // Stub connected node + live worktree.status with 12 changed files (must cap output at 10 + "+2 more")
    vi.spyOn(hub, "isNodeConnected").mockImplementation((nodeId) => nodeId === "node-dev");
    vi.spyOn(hub, "callNodeRpc").mockImplementation(async (_nodeId, method) => {
      if (method === "worktree.status") {
        return {
          worktreePath: "/tmp/nous-workspace/wt-ctx",
          branch: "feat/pre-run-context-compiler",
          exists: true,
          headOid: "abcdef1234567890fedcba0987654321abcdef12",
          ahead: 1,
          behind: 0,
          stagedCount: 2,
          unstagedCount: 8,
          untrackedCount: 2,
          clean: false,
          files: Array.from({ length: 12 }, (_, idx) => ({
            path:
              idx === 0
                ? "packages/protocol/src/knowledge.ts"
                : `apps/hub/src/file-${idx}.ts`,
            stagedStatus: idx < 2 ? "M" : "",
            unstagedStatus: idx >= 2 && idx < 10 ? "M" : "",
            untracked: idx >= 10,
          })),
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const pack = await hub.compilePreRunContextPack(childSess, {
      prompt: "Implement changes in packages/protocol/src/knowledge.ts",
    });

    expect(pack.xml.startsWith("<context_pack>\n")).toBe(true);
    expect(pack.xml.endsWith("\n</context_pack>")).toBe(true);
    expect(pack.byteSize).toBeLessThanOrEqual(PRE_RUN_CONTEXT_PACK_MAX_BYTES);
    expect(Buffer.byteLength(pack.xml, "utf-8")).toBe(pack.byteSize);

    // 1. Live worktree git snapshot included with short headOid and capped at 10 files (+2 more)
    expect(pack.worktreeSnapshot?.branch).toBe("feat/pre-run-context-compiler");
    expect(pack.worktreeSnapshot?.headOid).toBe("abcdef123456");
    expect(pack.worktreeSnapshot?.dirtyCount).toBe(12);
    expect(pack.worktreeSnapshot?.changedFiles).toHaveLength(10);
    expect(pack.xml).toContain("branch: feat/pre-run-context-compiler @ abcdef123456");
    expect(pack.xml).toContain("(+2 more changed files)");

    // 2. Path-matched and stage-matched memory cards prioritized first, and hitCount incremented!
    expect(pack.matchedMemoryCards[0]?.card.key).toBe("protocol-knowledge-pitfall");
    expect(pack.matchedMemoryCards[1]?.card.key).toBe("dev-stage-guide");
    expect(pack.matchedMemoryCards[0]?.card.hitCount).toBe(1);
    expect(pack.matchedMemoryCards[1]?.card.hitCount).toBe(1);
    expect(pack.xml).toContain("[project:pitfall/protocol-knowledge-pitfall]");
    expect(pack.xml).toContain("[bot:map/dev-stage-guide]");

    // Verify SQLite stats recorded real hits
    const stats = hub.orchestrator.listMemoryCardStats();
    const protoStat = stats.find((s) => s.key === "protocol-knowledge-pitfall");
    expect(protoStat?.hitCount).toBe(1);

    // 3. Workstream brief + contract doc excerpt included AND secrets redacted!
    expect(pack.workstreamIncluded).toBe(true);
    expect(pack.contractDocIncluded).toBe(true);
    expect(pack.xml).toContain("<workstream_anchor>");
    expect(pack.xml).toContain("contract (contract):");
    expect(pack.xml).not.toContain(fakeSecret);
    expect(pack.xml).toContain("[REDACTED_SECRET]");

    // 4. Minimal contextMode omits workstream anchor
    const minimalSess = hub.orchestrator.createSession({
      botId: workerBot.id,
      nodeId: "node-dev",
      projectId: project.id,
      workstreamId: ws.id,
      stageTag: "dev",
      contextMode: "minimal",
      worktreePath: "/tmp/nous-workspace/wt-ctx",
    });
    const minimalPack = await hub.compilePreRunContextPack(minimalSess, {
      prompt: "Review packages/protocol/src/knowledge.ts",
      recordMemoryHits: false,
    });
    expect(minimalPack.workstreamIncluded).toBe(false);
    expect(minimalPack.contractDocIncluded).toBe(false);
    expect(minimalPack.xml).not.toContain("<workstream_anchor>");
    expect(minimalPack.xml).toContain("<worktree_git>");
    expect(minimalPack.xml).toContain("<memory_cards>");

    // 5. Strict <= 3072 UTF-8 byte cap holds under oversized CJK + English brief/contract docs
    hub.orchestrator.updateWorkstream(ws.id, {
      briefMd: `超大简报 ${"中文内容描述架构细节与约束条件".repeat(140)}`,
    });
    hub.orchestrator.upsertWorkstreamDoc(ws.id, "contract.md", {
      title: "Huge Contract",
      contentMd: `Contract body ${"Detailed interface schema invariant ".repeat(250)}`,
      authorBotId: coordBot.id,
    });
    const oversizedPack = await hub.compilePreRunContextPack(childSess, {
      prompt: "Implement packages/protocol/src/knowledge.ts",
      recordMemoryHits: false,
    });
    expect(oversizedPack.byteSize).toBeLessThanOrEqual(PRE_RUN_CONTEXT_PACK_MAX_BYTES);
    expect(Buffer.byteLength(oversizedPack.xml, "utf-8")).toBeLessThanOrEqual(
      PRE_RUN_CONTEXT_PACK_MAX_BYTES,
    );
    expect(oversizedPack.xml.endsWith("</context_pack>")).toBe(true);
  });

  it("injects <context_pack> on Turn 0 of delegated child sessions via nous_bot_delegate and degrades gracefully when offline or RPC times out", async () => {
    const hub = createTestHub();
    await hub.knowledge.init();
    const { project, coordBot, workerBot } = seedBaseTopology(hub);

    await hub.knowledge.upsertMemoryCard({
      scope: "project",
      scopeSlug: "nous",
      category: "pitfall",
      key: "turn-lifecycle-guard",
      summary: "Keep systemPrompt intact for Turn 0 context pack",
      content: "Pre-run context pack appends after base knowledge & workstream context.",
      pathGlobs: ["apps/hub/src/services/turn-lifecycle.ts"],
    });

    const ws = hub.orchestrator.createWorkstream({
      title: "Delegation Turn 0 Pack",
      coordinatorBotId: coordBot.id,
      briefMd: "Ensure Turn 0 delegated sessions receive matched memory & git status.",
    });
    hub.orchestrator.upsertWorkstreamDoc(ws.id, "contract.md", {
      title: "Turn 0 Contract",
      contentMd: "All delegated children must respect <= 3KB context pack.",
      authorBotId: coordBot.id,
    });

    const parentSess = hub.orchestrator.createSession({
      botId: coordBot.id,
      nodeId: "node-dev",
      projectId: project.id,
      workstreamId: ws.id,
    });

    // Connected node with slow/timing-out worktree.status RPC -> must degrade gracefully without failing delegation!
    vi.spyOn(hub, "isNodeConnected").mockReturnValue(true);
    vi.spyOn(hub, "callNodeRpc").mockImplementation(async (_nodeId, method) => {
      if (method === "worktree.status") {
        // Simulate non-git error
        throw new Error("not a git repository");
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const delegateResp = await hub.tools.invokeTool(parentSess.id, "nous_bot_delegate", {
      targetBot: workerBot.id,
      prompt: "Update apps/hub/src/services/turn-lifecycle.ts for soft rollover",
      projectId: project.id,
      worktreeMode: "existing_worktree",
      worktreePath: "/tmp/nous-workspace/wt-non-git",
      stageTag: "dev",
    });
    expect(delegateResp.ok).toBe(true);
    const delegated = delegateResp.result as { delegatedSessionId: string; runId: string };

    expect(delegated.delegatedSessionId).toBeTruthy();

    // Inspect the enqueued Turn 0 `node.run_turn` outbox effect
    const effectRow = hub.coreDb.db
      .prepare(
        "SELECT payload_json FROM outbox_effects WHERE session_id = ? AND effect_type = 'node.run_turn' ORDER BY created_at DESC LIMIT 1",
      )
      .get(delegated.delegatedSessionId) as { payload_json: string } | undefined;
    expect(effectRow).toBeDefined();
    const payload = JSON.parse(effectRow!.payload_json) as {
      systemPrompt?: string;
      userPrompt?: string;
    };

    // userPrompt stays clean; systemPrompt includes base knowledge + <context_pack>
    expect(payload.userPrompt).toBe(
      "Update apps/hub/src/services/turn-lifecycle.ts for soft rollover",
    );
    expect(payload.systemPrompt).toContain("## L1 · Soul");
    expect(payload.systemPrompt).toContain("<context_pack>");
    expect(payload.systemPrompt).toContain("[project:pitfall/turn-lifecycle-guard]");
    expect(payload.systemPrompt).toContain("contract (contract.md):");
    expect(payload.systemPrompt).not.toContain("<worktree_git>"); // degraded cleanly on non-git error

    // Verify bounded timeout degradation (RPC never resolves -> finishes well under 500ms with custom 80ms timeout)
    vi.spyOn(hub, "callNodeRpc").mockImplementation(
      () => new Promise(() => undefined) as Promise<never>,
    );
    const childSess = hub.orchestrator.getSession(delegated.delegatedSessionId)!;
    const t0 = Date.now();
    const timedOutPack = await hub.compilePreRunContextPack(childSess, {
      prompt: "Inspect apps/hub/src/services/turn-lifecycle.ts",
      worktreeStatusTimeoutMs: 80,
      recordMemoryHits: false,
    });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(timedOutPack.worktreeSnapshot).toBeNull();
    expect(timedOutPack.xml).toContain("<memory_cards>");

    // Offline node also degrades cleanly without calling worktree.status
    vi.spyOn(hub, "isNodeConnected").mockReturnValue(false);
    const offlinePack = await hub.compilePreRunContextPack(childSess, {
      prompt: "Inspect apps/hub/src/services/turn-lifecycle.ts",
      recordMemoryHits: false,
    });
    expect(offlinePack.worktreeSnapshot).toBeNull();
    expect(offlinePack.xml).toContain("<memory_cards>");

    // Opt-out disabled mode returns empty pack
    const disabledPack = await hub.compilePreRunContextPack(childSess, {
      prompt: "Inspect apps/hub/src/services/turn-lifecycle.ts",
      disabled: true,
    });
    expect(disabledPack.xml).toBe("");
    expect(disabledPack.byteSize).toBe(0);
  });

  it("supports configurable bot softRolloverSteps (50..500) to trigger early rollover_warn & continuity refresh without altering unset defaults", async () => {
    const hub = createTestHub();
    await hub.knowledge.init();
    const { coordBot } = seedBaseTopology(hub);

    const sess = hub.orchestrator.createSession({
      botId: coordBot.id,
      nodeId: "node-dev",
    });

    // Simulate 75 steps (well below default 180 standard / 450 long-context soft warning)
    hub.coreDb.db
      .prepare("UPDATE sessions SET turn_count = 5, step_count = 75 WHERE id = ?")
      .run(sess.id);

    // 1. Default unset -> remains "ok", no rollover_warn emitted
    expect(hub.getBotSoftRolloverSteps(coordBot.id)).toBeNull();
    expect(hub.assessEffectiveRollover(sess.id).level).toBe("ok");

    // Reject out-of-range values
    expect(() => hub.setBotSoftRolloverSteps(coordBot.id, 49)).toThrow(/50 and 500/);
    expect(() => hub.setBotSoftRolloverSteps(coordBot.id, 501)).toThrow(/50 and 500/);

    // 2. Configure softRolloverSteps = 60 on coordinator bot
    expect(hub.setBotSoftRolloverSteps(coordBot.id, 60)).toBe(60);
    expect(hub.getBotSoftRolloverSteps(coordBot.id)).toBe(60);

    const assessed = hub.assessEffectiveRollover(sess.id);
    expect(assessed.level).toBe("soft_warn");
    expect(assessed.softRolloverSteps).toBe(60);
    expect(assessed.reason).toContain("softRolloverSteps (60)");

    // Submitting a turn via TurnLifecycleService emits durable `rollover_warn` and injects continuity refresh notice
    const turnLifecycle = (hub as unknown as {
      ctx: {
        services: {
          turnLifecycle: {
            submitTurnWithBriefRefreshAsync: (p: {
              callerId: string;
              requestId: string;
              sessionId: string;
              userPrompt: string;
            }) => Promise<{ runId: string }>;
          };
        };
      };
    }).ctx.services.turnLifecycle;

    await turnLifecycle.submitTurnWithBriefRefreshAsync({
      callerId: "test:soft-rollover",
      requestId: "req_soft_1",
      sessionId: sess.id,
      userPrompt: "Continue coordinating the wave",
    });

    const events = hub.orchestrator.listSessionEvents(sess.id);
    const warnEvents = events.filter((e) => e.kind === "rollover_warn");
    expect(warnEvents).toHaveLength(1);
    expect(warnEvents[0]?.payload).toMatchObject({
      stepCount: 75,
      softRolloverSteps: 60,
    });

    const outboxRow = hub.coreDb.db
      .prepare(
        "SELECT payload_json FROM outbox_effects WHERE session_id = ? AND effect_type = 'node.run_turn' ORDER BY created_at DESC LIMIT 1",
      )
      .get(sess.id) as { payload_json: string } | undefined;
    const outboxPayload = JSON.parse(outboxRow!.payload_json) as {
      systemContextUpdate?: string;
    };
    expect(outboxPayload.systemContextUpdate).toContain("Soft Rollover Warning");
    expect(outboxPayload.systemContextUpdate).toContain("softRolloverSteps=60");

    // 3. Clearing softRolloverSteps restores default behavior cleanly
    expect(hub.setBotSoftRolloverSteps(coordBot.id, null)).toBeNull();
    expect(hub.getBotSoftRolloverSteps(coordBot.id)).toBeNull();
    expect(hub.assessEffectiveRollover(sess.id).level).toBe("ok");
  });
});
