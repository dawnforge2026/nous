import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";
import { MCP_REGISTRARS } from "./mcp/index.js";
import { ROUTE_REGISTRARS } from "./routes/index.js";

describe("Hub Bounded State Memory (REST API, MCP Tools, L0 Hard-Block, Project Cross-Bot Sharing)", () => {
  const hubs: HubServer[] = [];
  const tempDirs: string[] = [];

  async function createTestHub(opts?: {
    memoryQuotas?: { global?: number; project?: number; bot?: number; pitfallPerScope?: number };
  }) {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-memory-"));
    tempDirs.push(dir);
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "test-memory-token",
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      memoryQuotas: opts?.memoryQuotas,
    });
    hubs.push(hub);
    await hub.knowledge.init();

    // Seed two nodes, one shared project, and two bots on different nodes
    hub.orchestrator.upsertNode({
      id: "node-alpha",
      name: "Alpha Workstation",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-alpha",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    hub.orchestrator.upsertNode({
      id: "node-beta",
      name: "Beta Workstation",
      platform: "darwin",
      arch: "arm64",
      publicKey: "pk-beta",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });

    const projectA = hub.orchestrator.createProject({
      name: "Nous Platform",
      nodeId: "node-alpha",
      repoPath: join(dir, "repo-nous"),
      defaultBranch: "main",
    });
    const projectB = hub.orchestrator.createProject({
      name: "Secret Other Project",
      nodeId: "node-beta",
      repoPath: join(dir, "repo-other"),
      defaultBranch: "main",
    });

    const botAlpha = hub.orchestrator.createBot({
      name: "Alpha Coder",
      slug: "alpha-coder",
      defaultNodeId: "node-alpha",
      defaultProvider: "codex-acp",
      defaultModel: "default",
      defaultProjectId: projectA.id,
      permissionPolicy: "L1",
      homeDir: hub.knowledge.getBotKnowledgeDir("alpha-coder"),
    });
    const botBeta = hub.orchestrator.createBot({
      name: "Beta Reviewer",
      slug: "beta-reviewer",
      defaultNodeId: "node-beta",
      defaultProvider: "codex-acp",
      defaultModel: "default",
      defaultProjectId: projectA.id,
      permissionPolicy: "L1",
      homeDir: hub.knowledge.getBotKnowledgeDir("beta-reviewer"),
    });

    const headers = {
      Authorization: "Bearer test-memory-token",
      "Content-Type": "application/json",
    };

    return { hub, dir, projectA, projectB, botAlpha, botBeta, headers };
  }

  afterEach(async () => {
    for (const h of hubs.splice(0)) {
      await h.stop();
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("serves all 5 pinned REST endpoints with exact contract shapes, stats, diagnostics, and draft promotion", async () => {
    const { hub, projectA, botAlpha, headers } = await createTestHub({
      memoryQuotas: { global: 2, project: 5, bot: 5, pitfallPerScope: 2 },
    });

    // 1. PUT /api/v1/knowledge/memory/card (global + project + bot)
    const putGlobalRes = await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "global",
        category: "preference",
        key: "code-style",
        summary: "Use strict TypeScript with NodeNext .js relative imports",
        content: "Always include .js extensions on relative imports.",
        verifiedAt: "2026-01-01", // stale (> 60d)
      }),
    });
    expect(putGlobalRes.status).toBe(200);
    const putGlobalJson = (await putGlobalRes.json()) as {
      card: Record<string, unknown>;
      commitOid: string;
    };
    expect(putGlobalJson.commitOid).toMatch(/^[0-9a-f]{40}$/);
    expect(putGlobalJson.card).toMatchObject({
      scope: "global",
      scopeId: null,
      scopeLabel: "global",
      category: "preference",
      key: "code-style",
      relativePath: "global/memory/preference/code-style.md",
      isExpired: false,
      isStale: true,
      hitCount: 0,
      lastHitAt: null,
      content: "Always include .js extensions on relative imports.",
    });

    const putProjRes = await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "project",
        projectId: projectA.id,
        category: "map",
        key: "hub-routes",
        summary: "Hub REST routes live under apps/hub/src/routes",
        content: "Mounted via buildHubHttpApp in apps/hub/src/routes/index.ts.",
        ttlDays: 30,
      }),
    });
    expect(putProjRes.status).toBe(200);
    const putProjJson = (await putProjRes.json()) as { card: Record<string, unknown> };
    expect(putProjJson.card).toMatchObject({
      scope: "project",
      scopeId: projectA.id,
      scopeLabel: "Nous Platform",
      category: "map",
      key: "hub-routes",
      ttlDays: 30,
    });
    expect(typeof putProjJson.card.expiresAt).toBe("string");

    const putBotRes = await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "bot",
        botId: botAlpha.id,
        category: "pitfall",
        key: "sqlite-fk-pragma",
        summary: "Toggle PRAGMA foreign_keys = OFF outside BEGIN IMMEDIATE",
        content: "SQLite ignores PRAGMA foreign_keys inside an active transaction.",
      }),
    });
    expect(putBotRes.status).toBe(200);
    const putBotJson = (await putBotRes.json()) as { card: Record<string, unknown> };
    expect(putBotJson.card).toMatchObject({
      scope: "bot",
      scopeId: "alpha-coder",
      scopeLabel: "Alpha Coder",
      category: "pitfall",
      key: "sqlite-fk-pragma",
    });

    // Validation / secret / quota errors return 400
    const secretVal = ["sk", "ant", "1234567890abcdef12345678"].join("-");
    const secretRes = await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "global",
        category: "env",
        key: "bad-secret",
        summary: "Leaky",
        content: `key=${secretVal}`,
      }),
    });
    expect(secretRes.status).toBe(400);
    expect(((await secretRes.json()) as { error: string }).error).toBe("SECRET_DETECTED");

    // Fill global quota (limit 2) and verify 3rd fails with 400 MEMORY_QUOTA_EXCEEDED
    const putGlobal2 = await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "global",
        category: "env",
        key: "second-global",
        summary: "Second global card",
        content: "Fills global quota to 2/2.",
      }),
    });
    expect(putGlobal2.status).toBe(200);

    const quotaErrRes = await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "global",
        category: "env",
        key: "third-global",
        summary: "Exceeds global quota",
        content: "Should be rejected.",
      }),
    });
    expect(quotaErrRes.status).toBe(400);
    expect(((await quotaErrRes.json()) as { error: string }).error).toBe("MEMORY_QUOTA_EXCEEDED");

    // 2. GET /api/v1/knowledge/memory/card increments hitCount & returns content
    const getCardRes1 = await hub.app.request(
      "/api/v1/knowledge/memory/card?scope=global&category=preference&key=code-style",
      { headers },
    );
    expect(getCardRes1.status).toBe(200);
    const getCardJson1 = (await getCardRes1.json()) as { card: Record<string, unknown> };
    expect(getCardJson1.card.hitCount).toBe(1);
    expect(typeof getCardJson1.card.lastHitAt).toBe("number");
    expect(getCardJson1.card.content).toBe("Always include .js extensions on relative imports.");

    // Missing card returns 404 MEMORY_CARD_NOT_FOUND
    const missingRes = await hub.app.request(
      "/api/v1/knowledge/memory/card?scope=global&category=env&key=does-not-exist",
      { headers },
    );
    expect(missingRes.status).toBe(404);
    expect(((await missingRes.json()) as { error: string }).error).toBe("MEMORY_CARD_NOT_FOUND");

    // 3. GET /api/v1/knowledge/memory returns exact cards[] & quotas shape
    const listRes = await hub.app.request("/api/v1/knowledge/memory?scope=all", { headers });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      cards: Array<Record<string, unknown>>;
      quotas: {
        global: { used: number; limit: number; pitfallUsed: number; pitfallLimit: number };
        projects: Record<string, { label: string; used: number; limit: number }>;
        bots: Record<string, { label: string; used: number; limit: number }>;
      };
    };
    expect(listJson.cards).toHaveLength(4);
    expect(listJson.cards[0]).not.toHaveProperty("content");
    expect(listJson.cards.find((c) => c.key === "code-style")?.hitCount).toBe(1);
    expect(listJson.quotas.global).toEqual({
      used: 2,
      limit: 2,
      pitfallUsed: 0,
      pitfallLimit: 2,
    });
    expect(listJson.quotas.projects[projectA.id]).toMatchObject({
      label: "Nous Platform",
      used: 1,
      limit: 5,
    });
    expect(listJson.quotas.bots["alpha-coder"]).toMatchObject({
      label: "Alpha Coder",
      used: 1,
      limit: 5,
    });

    // 4. GET /api/v1/knowledge/diagnostics includes enriched memoryDiagnostics
    const diagRes = await hub.app.request("/api/v1/knowledge/diagnostics", { headers });
    expect(diagRes.status).toBe(200);
    const diagJson = (await diagRes.json()) as {
      memoryDiagnostics?: {
        totalCards: number;
        staleCards: Array<{ key: string; hitCount: number }>;
        quotaWarnings: Array<{ scope: string; used: number; limit: number }>;
      };
    };
    expect(diagJson.memoryDiagnostics?.totalCards).toBe(4);
    expect(
      diagJson.memoryDiagnostics?.staleCards.find((c) => c.key === "code-style")?.hitCount,
    ).toBe(1);
    expect(
      diagJson.memoryDiagnostics?.quotaWarnings.some(
        (w) => w.scope === "global" && w.used === 2 && w.limit === 2,
      ),
    ).toBe(true);

    // 5. POST /api/v1/knowledge/memory/promote creates a memory_promote draft (201)
    const promoteRes = await hub.app.request("/api/v1/knowledge/memory/promote", {
      method: "POST",
      headers,
      body: JSON.stringify({
        scope: "bot",
        botId: "alpha-coder",
        category: "pitfall",
        key: "sqlite-fk-pragma",
        targetKind: "invariant",
        title: "SQLite PRAGMA foreign_keys rule",
      }),
    });
    expect(promoteRes.status).toBe(201);
    const promoteJson = (await promoteRes.json()) as {
      draft: { id: string; kind: string; sourceKind: string; title: string; contentMd: string };
    };
    expect(promoteJson.draft.kind).toBe("invariant");
    expect(promoteJson.draft.sourceKind).toBe("memory_promote");
    expect(promoteJson.draft.title).toBe("SQLite PRAGMA foreign_keys rule");

    // 6. DELETE /api/v1/knowledge/memory/card removes card & commits deletion
    const delRes = await hub.app.request(
      "/api/v1/knowledge/memory/card?scope=global&category=env&key=second-global&reason=cleanup",
      { method: "DELETE", headers },
    );
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as {
      ok: boolean;
      commitOid: string;
      relativePath: string;
    };
    expect(delJson.ok).toBe(true);
    expect(delJson.commitOid).toMatch(/^[0-9a-f]{40}$/);
    expect(delJson.relativePath).toBe("global/memory/env/second-global.md");

    const delAgain = await hub.app.request(
      "/api/v1/knowledge/memory/card?scope=global&category=env&key=second-global",
      { method: "DELETE", headers },
    );
    expect(delAgain.status).toBe(404);
  });

  it("shares project memory across different Bots on different Nodes via MCP tools and Turn 1 L4 context", async () => {
    const { hub, projectA, botAlpha, botBeta, headers } = await createTestHub();

    const sessAlpha = hub.orchestrator.createSession({
      botId: botAlpha.id,
      nodeId: "node-alpha",
      projectId: projectA.id,
    });
    const sessBeta = hub.orchestrator.createSession({
      botId: botBeta.id,
      nodeId: "node-beta",
      projectId: projectA.id,
    });

    // All 4 memory tools exist in "core" group for L1 sessions
    const toolsForAlpha = hub.tools.listToolsForSession(sessAlpha.id).map((t) => t.name);
    expect(toolsForAlpha).toContain("nous_memory_read");
    expect(toolsForAlpha).toContain("nous_memory_upsert");
    expect(toolsForAlpha).toContain("nous_memory_delete");
    expect(toolsForAlpha).toContain("nous_memory_promote");

    // Bot Alpha (on node-alpha) upserts a project memory card (projectId defaults from session!)
    const upsertOut = await hub.tools.invokeTool(sessAlpha.id, "nous_memory_upsert", {
      scope: "project",
      category: "map",
      key: "ci-matrix",
      summary: "CI runs on ubuntu-latest, macos-latest, windows-latest",
      content: "All PRs run TypeScript vitest + Rust cargo test across 3 OS runners.",
    });
    expect(upsertOut.ok).toBe(true);

    // Bot Beta (on node-beta, bound to the same projectA) sees it in Turn 1 compiled context automatically
    const ctxBetaRes = await hub.app.request(
      `/api/v1/knowledge/context?botId=${encodeURIComponent(botBeta.id)}&projectId=${encodeURIComponent(projectA.id)}`,
      { headers },
    );
    expect(ctxBetaRes.status).toBe(200);
    const compiledBeta = (await ctxBetaRes.json()) as { systemPromptSection: string };
    expect(compiledBeta.systemPromptSection).toContain("## L4 · Active Memory Index (Read on Demand)");
    expect(compiledBeta.systemPromptSection).toContain("[project:map/ci-matrix]");

    // Bot Beta reads the project card via nous_memory_read and increments hitCount
    const readOut = await hub.tools.invokeTool(sessBeta.id, "nous_memory_read", {
      scope: "project",
      category: "map",
      key: "ci-matrix",
    });
    expect(readOut.ok).toBe(true);
    const readRes = readOut.result as { found: boolean; card: { hitCount: number; content: string } };
    expect(readRes.found).toBe(true);
    expect(readRes.card.hitCount).toBe(1);
    expect(readRes.card.content).toContain("3 OS runners");

    // Promote via MCP creates memory_promote skill draft
    const promoteOut = await hub.tools.invokeTool(sessBeta.id, "nous_memory_promote", {
      scope: "project",
      category: "map",
      key: "ci-matrix",
      targetKind: "skill",
      title: "ci-matrix-guide",
    });
    expect(promoteOut.ok).toBe(true);
    const promotedDraft = (promoteOut.result as { draft: { sourceKind: string; kind: string } }).draft;
    expect(promotedDraft.sourceKind).toBe("memory_promote");
    expect(promotedDraft.kind).toBe("skill");

    // Delete via MCP removes the project card
    const delOut = await hub.tools.invokeTool(sessBeta.id, "nous_memory_delete", {
      scope: "project",
      category: "map",
      key: "ci-matrix",
      reason: "Promoted to skill",
    });
    expect(delOut.ok).toBe(true);
  });

  it("hard-blocks L0 / read-only / non-owner sessions from writing/deleting/promoting and isolates cross-bot/cross-project reads", async () => {
    const { hub, dir, projectA, projectB, botAlpha, botBeta, headers } = await createTestHub();

    // Seed cards across botAlpha, botBeta, projectA, projectB, and global via REST API
    const seedCard = async (body: Record<string, unknown>) => {
      const res = await hub.app.request("/api/v1/knowledge/memory/card", {
        method: "PUT",
        headers,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
    };
    await seedCard({
      scope: "global",
      category: "preference",
      key: "global-note",
      summary: "Shared global note",
      content: "Visible to everyone.",
    });
    await seedCard({
      scope: "bot",
      botId: botAlpha.id,
      category: "env",
      key: "alpha-private",
      summary: "Alpha private env",
      content: "Alpha only.",
    });
    await seedCard({
      scope: "bot",
      botId: botBeta.id,
      category: "env",
      key: "beta-private",
      summary: "Beta private env",
      content: "Beta secret workflow.",
    });
    await seedCard({
      scope: "project",
      projectId: projectA.id,
      category: "map",
      key: "project-a-map",
      summary: "Project A map",
      content: "Project A internals.",
    });
    await seedCard({
      scope: "project",
      projectId: projectB.id,
      category: "map",
      key: "project-b-map",
      summary: "Project B map",
      content: "Project B restricted internals.",
    });

    // Create an L0 read-only non-owner guest session bound to botAlpha + projectA
    const l0Session = hub.orchestrator.createSession({
      botId: botAlpha.id,
      nodeId: "node-alpha",
      projectId: projectA.id,
      source: "channel:feishu:non_owner",
    });
    hub.orchestrator.submitTurn({
      callerId: "channel:guest",
      requestId: "l0-guest-turn-1",
      sessionId: l0Session.id,
      cwd: dir,
      userPrompt: "Read-only guest question",
      permissionLevel: "L0",
    });

    // L0 tool list exposes nous_memory_read ONLY (hides upsert/delete/promote)
    const l0Tools = hub.tools.listToolsForSession(l0Session.id).map((t) => t.name);
    expect(l0Tools).toContain("nous_memory_read");
    expect(l0Tools).not.toContain("nous_memory_upsert");
    expect(l0Tools).not.toContain("nous_memory_delete");
    expect(l0Tools).not.toContain("nous_memory_promote");

    // L0 write / delete / promote are hard-blocked with FORBIDDEN_BY_L0_POLICY
    const upsertBlocked = await hub.tools.invokeTool(l0Session.id, "nous_memory_upsert", {
      scope: "global",
      category: "env",
      key: "hack",
      summary: "Should fail",
      content: "Blocked",
    });
    expect(upsertBlocked.ok).toBe(false);
    expect(upsertBlocked.error).toContain("FORBIDDEN_BY_L0_POLICY");

    const deleteBlocked = await hub.tools.invokeTool(l0Session.id, "nous_memory_delete", {
      scope: "global",
      category: "preference",
      key: "global-note",
      reason: "Attempted sabotage",
    });
    expect(deleteBlocked.ok).toBe(false);
    expect(deleteBlocked.error).toContain("FORBIDDEN_BY_L0_POLICY");

    const promoteBlocked = await hub.tools.invokeTool(l0Session.id, "nous_memory_promote", {
      scope: "global",
      category: "preference",
      key: "global-note",
      targetKind: "invariant",
    });
    expect(promoteBlocked.ok).toBe(false);
    expect(promoteBlocked.error).toContain("FORBIDDEN_BY_L0_POLICY");

    // L0 cross-bot read blocked
    const crossBotRead = await hub.tools.invokeTool(l0Session.id, "nous_memory_read", {
      scope: "bot",
      botId: botBeta.id,
      category: "env",
      key: "beta-private",
    });
    expect(crossBotRead.ok).toBe(false);
    expect(crossBotRead.error).toContain("FORBIDDEN_BY_L0_POLICY");

    // L0 cross-project read blocked
    const crossProjRead = await hub.tools.invokeTool(l0Session.id, "nous_memory_read", {
      scope: "project",
      projectId: projectB.id,
      category: "map",
      key: "project-b-map",
    });
    expect(crossProjRead.ok).toBe(false);
    expect(crossProjRead.error).toContain("FORBIDDEN_BY_L0_POLICY");

    // L0 list returns ONLY own bot + own project + global (never leaks beta-private or project-b-map!)
    const l0List = await hub.tools.invokeTool(l0Session.id, "nous_memory_read", {
      scope: "all",
    });
    expect(l0List.ok).toBe(true);
    const visibleKeys = ((l0List.result as { cards: Array<{ key: string }> }).cards ?? []).map(
      (c) => c.key,
    );
    expect(visibleKeys).toContain("alpha-private");
    expect(visibleKeys).toContain("project-a-map");
    expect(visibleKeys).toContain("global-note");
    expect(visibleKeys).not.toContain("beta-private");
    expect(visibleKeys).not.toContain("project-b-map");
  });

  it("exposes pathGlobs and stageTags on nous_memory_upsert MCP tool and REST PUT, round-trips, and matches ContextCompilerService immediately", async () => {
    const { hub, projectA, botAlpha, botBeta, headers } = await createTestHub();

    const sessAlpha = hub.orchestrator.createSession({
      botId: botAlpha.id,
      nodeId: "node-alpha",
      projectId: projectA.id,
    });
    const sessBeta = hub.orchestrator.createSession({
      botId: botBeta.id,
      nodeId: "node-beta",
      projectId: projectA.id,
      stageTag: "qa",
    });

    // 1. Verify MCP tool schema exposes pathGlobs and stageTags
    const upsertDef = hub.tools
      .listToolsForSession(sessAlpha.id)
      .find((t) => t.name === "nous_memory_upsert");
    expect(upsertDef).toBeDefined();
    const schemaProps = (upsertDef?.inputSchema as { properties?: Record<string, unknown> })
      ?.properties;
    expect(schemaProps).toHaveProperty("pathGlobs");
    expect(schemaProps).toHaveProperty("stageTags");

    // 2. Upsert card with pathGlobs & stageTags via nous_memory_upsert MCP tool
    const mcpUpsert = await hub.tools.invokeTool(sessAlpha.id, "nous_memory_upsert", {
      scope: "project",
      category: "pitfall",
      key: "hub-registry-order",
      summary: "Preserve deterministic MCP and route registrar order",
      content: "Keep spa-catch-all strictly last in ROUTE_REGISTRARS and preserve MCP order.",
      pathGlobs: ["apps/hub/src/routes/**", "apps/hub/src/mcp/index.ts"],
      stageTags: ["Dev", "QA"],
    });
    expect(mcpUpsert.ok).toBe(true);
    const upsertedCard = (mcpUpsert.result as { card: Record<string, unknown> }).card;
    expect(upsertedCard.pathGlobs).toEqual([
      "apps/hub/src/routes/**",
      "apps/hub/src/mcp/index.ts",
    ]);
    expect(upsertedCard.stageTags).toEqual(["dev", "qa"]);

    // 3. Round-trip via nous_memory_read
    const mcpRead = await hub.tools.invokeTool(sessBeta.id, "nous_memory_read", {
      scope: "project",
      category: "pitfall",
      key: "hub-registry-order",
    });
    expect(mcpRead.ok).toBe(true);
    const readCard = (mcpRead.result as { found: boolean; card: Record<string, unknown> }).card;
    expect(readCard.pathGlobs).toEqual([
      "apps/hub/src/routes/**",
      "apps/hub/src/mcp/index.ts",
    ]);
    expect(readCard.stageTags).toEqual(["dev", "qa"]);

    // 4. Reject unsafe path traversal globs via MCP and REST
    const badMcp = await hub.tools.invokeTool(sessAlpha.id, "nous_memory_upsert", {
      scope: "project",
      category: "pitfall",
      key: "bad-glob",
      summary: "Invalid traversal glob",
      content: "Should fail validation.",
      pathGlobs: ["../secrets/**"],
    });
    expect(badMcp.ok).toBe(false);

    const badRest = await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "project",
        projectId: projectA.id,
        category: "pitfall",
        key: "bad-rest-glob",
        summary: "Invalid traversal glob",
        content: "Should fail validation.",
        pathGlobs: ["../secrets/**"],
      }),
    });
    expect(badRest.status).toBe(400);

    // 5. REST PUT also round-trips pathGlobs and stageTags cleanly
    const restPut = await hub.app.request("/api/v1/knowledge/memory/card", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "bot",
        botId: botBeta.id,
        category: "map",
        key: "qa-playbook",
        summary: "QA stage verification checklist",
        content: "Run black-box E2E tests for affected routes.",
        stageTags: ["QA"],
      }),
    });
    expect(restPut.status).toBe(200);
    const restPutJson = (await restPut.json()) as { card: Record<string, unknown> };
    expect(restPutJson.card.stageTags).toEqual(["qa"]);

    // 6. Immediately matched and injected by ContextCompilerService
    const pack = await hub.compilePreRunContextPack(sessBeta, {
      prompt: "Verify modular registry edits in apps/hub/src/routes/index.ts",
    });
    expect(pack.matchedMemoryCards.map((m) => m.card.key)).toContain("hub-registry-order");
    expect(pack.matchedMemoryCards[0]?.card.key).toBe("hub-registry-order");
    expect(pack.matchedMemoryCards.map((m) => m.card.key)).toContain("qa-playbook");
    expect(pack.xml).toContain("[project:pitfall/hub-registry-order]");
    expect(pack.xml).toContain("[bot:map/qa-playbook]");
  });

  it("maintains deterministic, duplicate-free declarative MCP and HTTP route registrar registries", () => {
    const mcpIds = MCP_REGISTRARS.map((entry) => entry.id);
    expect(new Set(mcpIds).size).toBe(mcpIds.length);
    expect(mcpIds).toEqual([
      "knowledge-core",
      "memory",
      "delegation",
      "race",
      "collab-rooms",
      "recipes",
      "workstream",
      "worktree",
      "channel-schedule-decision",
      "browser-cua",
      "desktop-cua",
      "mobile-cua",
      "visual-grounding",
      "plugins",
      "lifecycle",
    ]);

    const routeIds = ROUTE_REGISTRARS.map((entry) => entry.id);
    expect(new Set(routeIds).size).toBe(routeIds.length);
    expect(routeIds.slice(0, 4)).toEqual([
      "federation-callback",
      "node-proxy-data",
      "middleware-pre-auth",
      "health-bootstrap",
    ]);
    expect(routeIds.at(-1)).toBe("spa-catch-all");
    expect(ROUTE_REGISTRARS.at(-1)?.phase).toBe("fallback");
  });
});
