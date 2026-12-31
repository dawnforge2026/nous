import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer, PER_TURN_RECALL_MAX_BYTES } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("Knowledge & Memory OS v2 — Phase 2 Hub Integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning remaining resources
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: unknown }> {
    const token = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `call-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    });
    const json = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
      error?: { message?: string };
    };
    if (json.error) {
      return { isError: true, text: json.error.message ?? "RPC error" };
    }
    const text = json.result?.content?.[0]?.text ?? "";
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    return { isError: Boolean(json.result?.isError), text, data };
  }

  function getHubServices(hub: HubServer) {
    return (hub as unknown as { ctx: { services: import("./context.js").HubServices } }).ctx.services;
  }

  function mockEphemeralNodeRpc(
    hub: HubServer,
    nodeId: string,
    handler: (payload: Record<string, unknown>) => string | Promise<string>,
  ) {
    const capturedCalls: Array<{ nodeId: string; method: string; payload: Record<string, unknown> }> = [];
    vi.spyOn(hub, "isNodeConnected").mockImplementation((id) => id === nodeId);
    vi.spyOn(hub, "sendNodeNotification").mockReturnValue(true);
    vi.spyOn(hub, "callNodeRpc").mockImplementation(async (nId, method, params) => {
      const payload = (params ?? {}) as Record<string, unknown>;
      capturedCalls.push({ nodeId: nId, method, payload });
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
        const out = await handler(payload);
        setTimeout(() => {
          const pending = resolvers.get(runId);
          if (pending) {
            clearTimeout(pending.timer);
            resolvers.delete(runId);
            pending.resolve(out);
          }
        }, 5);
      }
      return { ok: true } as never;
    });
    return { capturedCalls };
  }

  it("AC2a: provider='none' hybridSearch fuses BM25 + Alias Expansion + Entity 1-Hop Graph to recall cards with zero direct keyword overlap", async () => {
    const dir = makeDir("nous-kv2-p2-hybrid-none");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "kv2-p2-token",
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      memoryGcTickMs: 0,
      knowledgeSearch: {
        embedding: { provider: "none", timeoutMs: 4000 },
        aliasGroups: [["ledgerdb", "aurora-finance", "财务主库"]],
      },
    });
    cleanups.push(() => hub.stop());
    await hub.knowledge.init();
    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-h1",
      name: "Node H1",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-h1",
      status: "online",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const proj = hub.orchestrator.createProject({
      name: "Core Platform",
      nodeId: "node-h1",
      repoPath: join(dir, "repo"),
      defaultBranch: "main",
    });
    const bot = hub.orchestrator.createBot({
      name: "Architect Bot",
      slug: "architect-bot",
      defaultNodeId: "node-h1",
      defaultProvider: "mock-acp",
      defaultModel: "default",
      defaultProjectId: proj.id,
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, projectId: proj.id });

    // Card 1: stored under "aurora-finance" with entity "settlement-bus" (ZERO mention of "财务主库")
    await getHubServices(hub).memory.upsertCard({
      scope: "project",
      projectId: proj.id,
      category: "decision",
      key: "aurora-finance-read-replica",
      summary: "Route reporting queries to aurora-finance read replica",
      content: "Aurora-finance primary handles settlement-bus writes only; analytics must hit replica.",
      confidence: 0.92,
      entities: ["aurora-finance", "settlement-bus"],
    });

    // Card 2: shares entity "settlement-bus", ZERO lexical overlap with "财务主库" or "aurora-finance"
    await getHubServices(hub).memory.upsertCard({
      scope: "project",
      projectId: proj.id,
      category: "pitfall",
      key: "idempotency-window-limit",
      summary: "Replay window expires after 24 hours on retry queue",
      content: "Deduplication keys purge daily at 00:00 UTC.",
      confidence: 0.9,
      entities: ["settlement-bus"],
    });

    // Query using ONLY the configured Chinese alias "财务主库" -> recalls Card 1 via alias expansion
    // AND recalls Card 2 via 1-hop entity graph ("settlement-bus") despite zero direct keyword overlap!
    const res = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_search", {
      query: "财务主库",
      limit: 10,
    });
    expect(res.isError).toBe(false);
    expect(Buffer.byteLength(res.text, "utf-8")).toBeLessThanOrEqual(6144);
    const data = res.data as { knowledgeHits: Array<{ kind: string; name: string }> };
    const hitNames = data.knowledgeHits.map((h) => h.name);
    expect(hitNames).toContain("decision/aurora-finance-read-replica");
    expect(hitNames).toContain("pitfall/idempotency-window-limit");

    // Also verify compilePerTurnRecallContext recalls via alias/entity + injects Live State Board slice
    getHubServices(hub).stateBoards.upsertBoard({
      scope: "project",
      projectId: proj.id,
      key: "aurora-finance-rollout",
      summary: "Aurora finance replica rollout 80% complete",
      content: "Traffic shifted to replica in eu-west; us-east pending Friday.",
      ttlDays: 7,
    });
    const recall = hub.compilePerTurnRecallContext(sess, {
      userPrompt: "检查一下 财务主库 rollout 状态",
    });
    expect(recall.byteSize).toBeLessThanOrEqual(PER_TURN_RECALL_MAX_BYTES);
    expect(recall.xml).toContain("aurora-finance-read-replica");
    expect(recall.xml).toContain("<live_state_boards>");
    expect(recall.xml).toContain("aurora-finance-rollout");
  });

  it("AC2b: mocked openai_compat embedding server embeds incrementally (skipping unchanged chunks), fuses cosine via RRF, never leaks tokenFile secret, and degrades gracefully on HTTP 500", async () => {
    const dir = makeDir("nous-kv2-p2-hybrid-emb");
    const secretToken = "sk-live-super-secret-embedding-token-42424242";
    const tokenFile = join(dir, "emb-secret.txt");
    writeFileSync(tokenFile, `${secretToken}\n`, "utf-8");

    let failMode = false;
    const embeddedInputs: string[] = [];
    const seenAuthHeaders: string[] = [];

    // Deterministic mock semantic embeddings:
    // - "quantum-flux-card" text & query "flux-semantic-probe" map to vector [1, 0, 0]
    // - everything else maps to [0, 1, 0]
    const mockFetch: typeof fetch = async (_url, init) => {
      if (failMode) {
        return new Response("upstream unavailable", { status: 500 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuthHeaders.push(headers.authorization ?? "");
      const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      const data = body.input.map((text, index) => {
        embeddedInputs.push(text);
        const isTarget =
          text.includes("quantum-flux-card") || text.includes("flux-semantic-probe");
        return {
          index,
          embedding: isTarget ? [1.0, 0.0, 0.0] : [0.0, 1.0, 0.0],
        };
      });
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "kv2-p2-emb-token",
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      memoryGcTickMs: 0,
      knowledgeSearch: {
        embedding: {
          provider: "openai_compat",
          baseUrl: "http://127.0.0.1:18080/v1",
          model: "mock-embed-v1",
          tokenFile,
          timeoutMs: 2000,
        },
      },
      knowledgeEmbeddingFetch: mockFetch,
    });
    cleanups.push(() => hub.stop());
    await hub.knowledge.init();

    await getHubServices(hub).memory.upsertCard({
      scope: "global",
      category: "map",
      key: "quantum-flux-card",
      summary: "Subsurface telemetry pipeline",
      content: "Pipelines ingest sensor telemetry via ring buffers.",
    });
    await getHubServices(hub).memory.upsertCard({
      scope: "global",
      category: "env",
      key: "unrelated-node-env",
      summary: "Local Node 22 runtime path",
      content: "Node 22 LTS is installed via nvm.",
    });

    const knowledgeIndex = getHubServices(hub).knowledgeIndex;
    knowledgeIndex.syncNow({ triggerEmbeddingRefresh: false });

    // First refresh embeds all remaining chunks; both memory cards are persisted in knowledge_embeddings
    const firstRefresh = await knowledgeIndex.refreshEmbeddingsNow();
    expect(firstRefresh.enabled).toBe(true);
    expect(firstRefresh.failed).toBe(false);
    const storedEmbeddings = hub.orchestrator.listKnowledgeEmbeddings(
      knowledgeIndex.getEmbeddingClient().modelId,
    );
    expect(storedEmbeddings.length).toBeGreaterThanOrEqual(2);
    expect(seenAuthHeaders[0]).toBe(`Bearer ${secretToken}`);

    // Second refresh with zero content changes embeds 0 chunks (content-hash skip!)
    const callsBeforeSecond = embeddedInputs.length;
    const secondRefresh = await knowledgeIndex.refreshEmbeddingsNow();
    expect(secondRefresh.embedded).toBe(0);
    expect(embeddedInputs.length).toBe(callsBeforeSecond);

    // Semantic query ("flux-semantic-probe") has ZERO lexical overlap with "quantum-flux-card",
    // yet dense vector cosine similarity via RRF recalls "map/quantum-flux-card" as #1!
    const semanticHits = await knowledgeIndex.hybridSearch("flux-semantic-probe", undefined, {
      limit: 5,
    });
    expect(semanticHits.length).toBeGreaterThanOrEqual(1);
    expect(semanticHits[0]?.name).toBe("map/quantum-flux-card");
    expect(semanticHits[0]?.signals?.vectorRank).toBe(1);
    expect(JSON.stringify(semanticHits)).not.toContain(secretToken);

    // Verify tokenFile secret NEVER appears anywhere in SQLite chunks or embeddings
    const allChunksJson = JSON.stringify(hub.orchestrator.listKnowledgeChunks());
    expect(allChunksJson).not.toContain(secretToken);

    // Now simulate upstream HTTP 500 -> search seamlessly degrades to lexical+entity without throwing!
    failMode = true;
    const degradedHits = await knowledgeIndex.hybridSearch("Subsurface telemetry", undefined, {
      limit: 5,
    });
    expect(degradedHits.length).toBeGreaterThanOrEqual(1);
    expect(degradedHits[0]?.name).toBe("map/quantum-flux-card");
  });

  it("AC3: Cognitive Memory v2 (decision, confidence/entities/evidence/supersedes, corroborate, similarCards) and Live State Boards (MCP + REST, L0 blocking, secret guard, 4KB cap, GC prune)", async () => {
    const dir = makeDir("nous-kv2-p2-boards");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "kv2-p2-boards-token",
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      memoryGcTickMs: 0,
    });
    cleanups.push(() => hub.stop());
    await hub.knowledge.init();
    const info = await hub.start();
    const headers = {
      authorization: "Bearer kv2-p2-boards-token",
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-b1",
      name: "Node B1",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-b1",
      status: "online",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const proj = hub.orchestrator.createProject({
      name: "Demo Repo",
      nodeId: "node-b1",
      repoPath: join(dir, "repo"),
      defaultBranch: "main",
    });
    const botL1 = hub.orchestrator.createBot({
      name: "Writer Bot",
      slug: "writer-bot",
      defaultNodeId: "node-b1",
      defaultProvider: "mock-acp",
      defaultModel: "default",
      defaultProjectId: proj.id,
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const botL0 = hub.orchestrator.createBot({
      name: "Reader Bot",
      slug: "reader-bot",
      defaultNodeId: "node-b1",
      defaultProvider: "mock-acp",
      defaultModel: "default",
      defaultProjectId: proj.id,
      permissionPolicy: "L0",
      homeDir: dir,
    });

    const sessL1 = hub.orchestrator.createSession({ botId: botL1.id, projectId: proj.id });
    const sessL0 = hub.orchestrator.createSession({ botId: botL0.id, projectId: proj.id });

    // 1. Cognitive Memory v2 via MCP upsert + REST corroborate + similarCards hint
    const up1 = await callMcpTool(info.baseUrl, hub, sessL1.id, "nous_memory_upsert", {
      scope: "project",
      category: "decision",
      key: "wal-journal-mode",
      summary: "Use SQLite WAL journal mode for Hub persistence",
      content: "SQLite WAL enables concurrent readers during transactional writes.",
      confidence: 0.8,
      entities: ["SQLite", "Hub-DB"],
      evidence: [{ session: sessL1.id, date: "2026-12-30", turn: 1 }],
      supersedes: ["env/legacy-rollback-journal"],
    });
    expect(up1.isError).toBe(false);
    const up1Data = up1.data as { card: { category: string; confidence: number; entities: string[]; supersedes: string[] } };
    expect(up1Data.card.category).toBe("decision");
    expect(up1Data.card.confidence).toBe(0.8);
    expect(up1Data.card.entities).toEqual(["sqlite", "hub-db"]);
    expect(up1Data.card.supersedes).toEqual(["env/legacy-rollback-journal"]);

    // Upserting a near-duplicate key surfaces `similarCards` warning
    const upSimilar = await callMcpTool(info.baseUrl, hub, sessL1.id, "nous_memory_upsert", {
      scope: "project",
      category: "decision",
      key: "wal-journal-mode-dup",
      summary: "Use SQLite WAL journal mode for Hub persistence",
      content: "SQLite WAL enables concurrent readers during transactional writes in Hub.",
    });
    expect(upSimilar.isError).toBe(false);
    const simData = upSimilar.data as { similarCards?: Array<{ key: string }> };
    expect(simData.similarCards?.some((c) => c.key === "wal-journal-mode")).toBe(true);

    // Corroborate via REST increments confidence +0.05 without rewriting body
    const corRes = await fetch(`${info.baseUrl}/api/v1/knowledge/memory/corroborate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        scope: "project",
        projectId: proj.id,
        category: "decision",
        key: "wal-journal-mode",
        sessionId: "sess_corroborate_2",
        turnIndex: 5,
        date: "2026-12-30",
      }),
    });
    expect(corRes.status).toBe(200);
    const corJson = (await corRes.json()) as {
      changed: boolean;
      previousConfidence: number;
      confidence: number;
      card: { content: string; evidence: Array<{ session: string }> };
    };
    expect(corJson.changed).toBe(true);
    expect(corJson.previousConfidence).toBe(0.8);
    expect(corJson.confidence).toBe(0.85);
    expect(corJson.card.content).toBe("SQLite WAL enables concurrent readers during transactional writes.");
    expect(corJson.card.evidence).toHaveLength(2);

    // 2. Live State Boards MCP + REST + security guards
    // Owner L0 keeps constant KV-cache-safe toolset; non-owner locked L0 hides write tools
    const l0Tools = hub.tools.listToolsForSession(sessL0.id).map((t) => t.name);
    expect(l0Tools).toContain("nous_state_board_read");
    const guestLockedL0 = hub.orchestrator.createSession({
      botId: sessL0.botId,
      title: "Guest Locked L0",
      ownerLockedReadonly: true,
    });
    const guestL0Tools = hub.tools.listToolsForSession(guestLockedL0.id).map((t) => t.name);
    expect(guestL0Tools).toContain("nous_state_board_read");
    expect(guestL0Tools).not.toContain("nous_state_board_upsert");
    expect(guestL0Tools).not.toContain("nous_state_board_delete");

    // L0 direct call to upsert/delete is hard-blocked
    const l0UpsertBlocked = await callMcpTool(info.baseUrl, hub, sessL0.id, "nous_state_board_upsert", {
      scope: "global",
      key: "release-train",
      summary: "Blocked L0",
      content: "Should fail",
    });
    expect(l0UpsertBlocked.isError).toBe(true);
    expect(l0UpsertBlocked.text).toContain("FORBIDDEN");

    // Secret guard blocks API key in state board content
    const fakeGhPat = ["ghp", "1234567890abcdef1234567890abcdef123456"].join("_");
    const secretBlocked = await callMcpTool(info.baseUrl, hub, sessL1.id, "nous_state_board_upsert", {
      scope: "project",
      key: "bad-secret-board",
      summary: "Attempt secret write",
      content: `token=${fakeGhPat}`,
    });
    expect(secretBlocked.isError).toBe(true);

    // 4KB cap enforced on state board content
    const oversizeBlocked = await callMcpTool(info.baseUrl, hub, sessL1.id, "nous_state_board_upsert", {
      scope: "project",
      key: "oversize-board",
      summary: "Too big",
      content: "x".repeat(4200),
    });
    expect(oversizeBlocked.isError).toBe(true);

    // Valid state board upsert via MCP + read via L0 MCP + REST GET/PUT/DELETE
    const boardUp = await callMcpTool(info.baseUrl, hub, sessL1.id, "nous_state_board_upsert", {
      scope: "project",
      key: "release-v2",
      summary: "Release v2 readiness tracker",
      content: "- [x] Migration v42\n- [ ] Canary deploy",
      ttlDays: 1,
    });
    expect(boardUp.isError).toBe(false);

    const boardReadL0 = await callMcpTool(info.baseUrl, hub, sessL0.id, "nous_state_board_read", {
      scope: "project",
      key: "release-v2",
    });
    expect(boardReadL0.isError).toBe(false);
    expect((boardReadL0.data as { found: boolean; board: { key: string } }).board.key).toBe("release-v2");

    const restList = await fetch(`${info.baseUrl}/api/v1/knowledge/state-boards?scope=project&projectId=${proj.id}`, {
      headers,
    });
    expect(restList.status).toBe(200);
    expect(((await restList.json()) as { boards: unknown[] }).boards).toHaveLength(1);

    // GC prunes expired Live State Boards and reports `expiredStateBoardsRemoved`
    const futureNow = new Date(Date.now() + 3 * 86_400_000);
    const gcDry = await getHubServices(hub).memoryConsolidator.runMemoryGc({
      dryRun: true,
      now: futureNow,
    });
    expect(gcDry.expiredStateBoardsRemoved).toBe(1);

    const gcReal = await getHubServices(hub).memoryConsolidator.runMemoryGc({
      dryRun: false,
      now: futureNow,
    });
    expect(gcReal.expiredStateBoardsRemoved).toBe(1);
    expect(hub.orchestrator.listLiveStateBoards({ includeExpired: true })).toHaveLength(0);
  });

  it("AC4: Signal-Gated Consolidator skips low-signal turns, injects preceding assistant turn on correction, downgrades >=0.94 rewrites to corroborate, writes state boards, and captures redacted skill_seeds (max 2)", async () => {
    const dir = makeDir("nous-kv2-p2-consolidator");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "kv2-p2-cons-token",
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      artifactPruneIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      anomalyScanIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      memoryGcTickMs: 0,
      memoryConsolidator: {
        enabled: true,
        timeoutMs: 5000,
        maxOpsPerRun: 8,
        minSignalScore: 3,
        sessionCooldownMs: 60_000,
      },
    });
    cleanups.push(() => hub.stop());
    await hub.knowledge.init();
    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-c1",
      name: "Node C1",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-c1",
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
    const proj = hub.orchestrator.createProject({
      name: "Signal Project",
      nodeId: "node-c1",
      repoPath: join(dir, "repo"),
      defaultBranch: "main",
    });
    const bot = hub.orchestrator.createBot({
      name: "Signal Bot",
      slug: "signal-bot",
      defaultNodeId: "node-c1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      defaultProjectId: proj.id,
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, projectId: proj.id });

    // Seed an existing card to test anti-churn semantic guard (>= 0.94 -> downgrade to corroborate)
    await getHubServices(hub).memory.upsertCard({
      scope: "project",
      projectId: proj.id,
      category: "preference",
      key: "package-manager",
      summary: "Always use pnpm instead of npm for workspace installs",
      content: "Run pnpm install --frozen-lockfile and never run npm install in this monorepo.",
      confidence: 0.85,
    });

    const consolidator = getHubServices(hub).memoryConsolidator;

    // Turn 1: low-signal assistant response (score 0 < 3 -> skipped!)
    const t1 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-sig-1",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "Install the workspace dependencies",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "done",
        finalText: "I ran npm install in the root directory and updated package-lock.json.",
      },
    });
    expect(consolidator.computeTurnSignalScore({
      sessionId: sess.id,
      turnIndex: t1.turnIndex,
      finalText: "I ran npm install in the root directory and updated package-lock.json.",
    }).score).toBe(0);
    expect(consolidator.schedulePostTurnConsolidation({
      sessionId: sess.id,
      turnIndex: t1.turnIndex,
      finalText: "I ran npm install in the root directory and updated package-lock.json.",
    })).toBe(false);

    // Turn 2: user correction turn -> score >= 4 AND buildTurnEvidence includes Turn 1's assistant summary!
    const t2 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-sig-2",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "不对，别再用 npm install 了，以后统一用 pnpm!",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: {
        type: "done",
        finalText: "Got it, switched to pnpm install --frozen-lockfile.",
      },
    });

    const sig2 = consolidator.computeTurnSignalScore({
      sessionId: sess.id,
      turnIndex: t2.turnIndex,
      finalText: "Got it, switched to pnpm install --frozen-lockfile.",
    });
    expect(sig2.score).toBeGreaterThanOrEqual(4);
    expect(sig2.isCorrection).toBe(true);

    const evidence = consolidator.buildTurnEvidence({
      session: hub.orchestrator.getSession(sess.id)!,
      turnIndex: t2.turnIndex,
      triggerReason: "user_correction_or_remember",
    });
    expect(evidence.evidenceText).toContain("Preceding Assistant Turn (Being Corrected)");
    expect(evidence.evidenceText).toContain("npm install in the root directory");

    // Mock consolidator plan emitting:
    // 1) Near-identical rewrite of `preference/package-manager` -> auto-downgraded to `corroborate`!
    // 2) `upsert_state_board` -> writes to SQLite live_state_boards!
    // 3) 3x `emit_skill_seed` (1 with a secret token to verify redaction, 3rd capped by 2-seed limit!)
    const fakeSeedPat = ["ghp", "1234567890abcdef1234567890abcdef123456"].join("_");
    const { capturedCalls } = mockEphemeralNodeRpc(hub, "node-c1", () =>
      JSON.stringify({
        ops: [
          {
            op: "update",
            scope: "project",
            category: "preference",
            key: "package-manager",
            summary: "Always use pnpm instead of npm for workspace installs",
            content: "Run pnpm install --frozen-lockfile and never run npm install in this monorepo",
          },
          {
            op: "upsert_state_board",
            scope: "project",
            key: "migration-tracker",
            summary: "Phase 2 rollout board",
            content: "- [x] SQLite v42\n- [ ] QA verification",
            ttlDays: 7,
          },
          {
            op: "emit_skill_seed",
            scope: "bot",
            title: "Monorepo Frozen Lockfile Recovery",
            problem: `Lockfile mismatch after accidental npm install using ${fakeSeedPat}`,
            steps: ["rm -f package-lock.json", "pnpm install --frozen-lockfile"],
            verification: "git status clean and pnpm test passes",
            domainTags: ["pnpm", "monorepo"],
          },
          {
            op: "emit_skill_seed",
            scope: "bot",
            title: "SQLite WAL Inspection",
            problem: "Check WAL checkpoint status",
            steps: ["sqlite3 hub.sqlite 'PRAGMA wal_checkpoint(PASSIVE);'"],
            verification: "Checkpoint returns 0 busy frames",
            domainTags: ["sqlite"],
          },
          {
            op: "emit_skill_seed",
            scope: "bot",
            title: "Third Seed Should Be Capped",
            problem: "Exceeds 2 seeds per run cap",
            steps: ["step 1"],
            verification: "none",
            domainTags: ["extra"],
          },
        ],
      }),
    );

    const run = await consolidator.consolidateSession({
      sessionId: sess.id,
      turnIndex: t2.turnIndex,
      triggerReason: "user_correction_or_remember",
    });

    expect(capturedCalls).toHaveLength(1);
    expect(String(capturedCalls[0]?.payload.userPrompt)).toContain("Preceding Assistant Turn (Being Corrected)");
    expect(run.detailStatus).toBe("applied");

    // 1. Verify Anti-Churn downgrade to `corroborate` (body untouched, confidence incremented 0.85 -> 0.90!)
    const antiChurnOp = run.opResults?.find((r) => r.key === "package-manager");
    expect(antiChurnOp?.op).toBe("corroborate");
    expect(antiChurnOp?.downgradedFrom).toBe("update");
    expect(antiChurnOp?.outcome).toBe("applied");

    const updatedCard = getHubServices(hub).memory.readCard({
      scope: "project",
      projectId: proj.id,
      category: "preference",
      key: "package-manager",
      recordHit: false,
    });
    expect(updatedCard?.confidence).toBe(0.9);
    expect(updatedCard?.content).toBe(
      "Run pnpm install --frozen-lockfile and never run npm install in this monorepo.",
    );

    // 2. Verify Live State Board written in SQLite
    const board = getHubServices(hub).stateBoards.getBoard({
      scope: "project",
      projectId: proj.id,
      key: "migration-tracker",
    });
    expect(board?.summary).toBe("Phase 2 rollout board");

    // 3. Verify Skill Seeds stored in SQLite (max 2, secret redacted, accessible via REST /api/v1/knowledge/seeds)
    const seedsRes = await fetch(`${info.baseUrl}/api/v1/knowledge/seeds?status=open`, {
      headers: { authorization: "Bearer kv2-p2-cons-token" },
    });
    expect(seedsRes.status).toBe(200);
    const seedsJson = (await seedsRes.json()) as {
      seeds: Array<{ title: string; problem: string }>;
    };
    expect(seedsJson.seeds).toHaveLength(2);
    const seed1 = seedsJson.seeds.find((s) => s.title === "Monorepo Frozen Lockfile Recovery");
    expect(seed1).toBeDefined();
    expect(seed1?.problem).not.toContain(fakeSeedPat);
    expect(seed1?.problem).toContain("[REDACTED");

    // Verify 3rd seed was filtered by the 2-seed cap
    const cappedOp = run.opResults?.find((r) => r.key === "Third Seed Should Be Capped");
    expect(cappedOp?.outcome).toBe("skipped_filtered");
  });
});
