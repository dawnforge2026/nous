import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer, PER_TURN_RECALL_MAX_BYTES } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("Knowledge & Memory OS v2 — Phase 1 Hub Integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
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

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }): Promise<{ ws: WebSocket }> {
    const keyPair = generateEd25519KeyPair();
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Mock node handshake timeout")), 5000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, opts.nodeId, keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: `reg-${opts.nodeId}`,
              priority: "control",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["mock-acp"],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: opts.allowedRoots,
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === `reg-${opts.nodeId}` && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.method && msg.id !== undefined) {
          try {
            const result = opts.onRpc ? await opts.onRpc(msg.method, msg.params ?? {}) : { ok: true };
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          }
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    return { ws };
  }

  async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4000): Promise<T> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = fn();
      if (val !== undefined) return val;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("Timed out waiting for condition");
  }

  it("AC1: enforces <= 6144B compact payload on nous_knowledge_search (no references[] dump), ranks exact memory card above 1,500-ref skill, and supports cross-scope all while blocking L0", async () => {
    const dir = makeDir("nous-kv2-ac1");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "kv2-ac1-token",
      allowAutoEnroll: true,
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

    // Seed a synthetic 1,500-reference mega-skill under global/skills/mega-cli
    const megaDir = join(dir, "knowledge", "global", "skills", "mega-cli");
    const megaRefsDir = join(megaDir, "references");
    mkdirSync(megaRefsDir, { recursive: true });
    writeFileSync(
      join(megaDir, "SKILL.md"),
      [
        "---",
        "name: mega-cli",
        "description: Enterprise CLI suite with 1500 subcommands including invoice billing reports",
        "---",
        "# Mega CLI",
        "Use subcommands in references/.",
      ].join("\n"),
      "utf-8",
    );
    for (let i = 0; i < 1500; i += 1) {
      const fname =
        i < 4
          ? `invoice-billing-header-${i}.md`
          : `cmd-reference-${String(i).padStart(4, "0")}.md`;
      writeFileSync(join(megaRefsDir, fname), `# Reference ${i}\nDetails.\n`, "utf-8");
    }

    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Node 1",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-1",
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
    const projA = hub.orchestrator.createProject({
      name: "Project Alpha",
      nodeId: "node-1",
      repoPath: join(dir, "repo-a"),
      defaultBranch: "main",
    });
    const projB = hub.orchestrator.createProject({
      name: "Project Beta",
      nodeId: "node-1",
      repoPath: join(dir, "repo-b"),
      defaultBranch: "main",
    });

    const botL1 = hub.orchestrator.createBot({
      name: "Bot One",
      slug: "bot-one",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "default",
      defaultProjectId: projA.id,
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const botL0 = hub.orchestrator.createBot({
      name: "Bot ReadOnly",
      slug: "bot-ro",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "default",
      defaultProjectId: projA.id,
      permissionPolicy: "L0",
      homeDir: dir,
    });

    // Concise exact memory card in projA + cross-project memory card in projB + pack card
    await hub.knowledge.upsertMemoryCard({
      scope: "project",
      scopeSlug: "project-alpha",
      category: "pitfall",
      key: "invoice-billing-header",
      summary: "Invoice billing header requires X-Billing-Tenant",
      content: "Pass X-Billing-Tenant on invoice billing header requests to avoid 403.",
    });
    await hub.knowledge.upsertMemoryCard({
      scope: "project",
      scopeSlug: "project-beta",
      category: "env",
      key: "beta-secret-marker",
      summary: "Project Beta cross-scope marker CrossScopeNeedle42",
      content: "CrossScopeNeedle42 is only stored in Project Beta.",
    });
    await hub.knowledge.upsertMemoryCard({
      scope: "pack",
      scopeSlug: "shared-ops",
      category: "map",
      key: "ops-marker",
      summary: "Pack cross-scope marker CrossScopeNeedle42",
      content: "CrossScopeNeedle42 is also stored in shared-ops pack.",
    });

    const sessL1 = hub.orchestrator.createSession({ botId: botL1.id, projectId: projA.id });
    const sessL0 = hub.orchestrator.createSession({ botId: botL0.id, projectId: projA.id });

    // 1. Search matching both concise memory card AND 1,500-ref skill
    const searchRes = await callMcpTool(info.baseUrl, hub, sessL1.id, "nous_knowledge_search", {
      query: "invoice billing header",
      limit: 10,
    });
    expect(searchRes.isError).toBe(false);
    expect(Buffer.byteLength(searchRes.text, "utf-8")).toBeLessThanOrEqual(6144);

    const payload = searchRes.data as {
      skills: Array<{
        name: string;
        references?: unknown;
        referenceCount?: number;
        matchedReferences?: string[];
      }>;
      knowledgeHits: Array<{
        kind: string;
        name: string;
        referenceCount?: number;
        matchedReferences?: string[];
      }>;
    };
    expect(payload.knowledgeHits.length).toBeGreaterThanOrEqual(2);
    expect(payload.knowledgeHits[0]?.kind).toBe("memory");
    expect(payload.knowledgeHits[0]?.name).toBe("pitfall/invoice-billing-header");

    const megaSkill = payload.skills.find((s) => s.name === "mega-cli");
    expect(megaSkill).toBeDefined();
    expect(megaSkill?.references).toBeUndefined();
    expect(megaSkill?.referenceCount).toBe(1500);
    expect(megaSkill?.matchedReferences?.length).toBeGreaterThan(0);
    expect(megaSkill?.matchedReferences?.length).toBeLessThanOrEqual(3);

    // 2. L1 scope="all" finds cross-project & cross-pack memory cards; L0 scope="all" is blocked
    const allRes = await callMcpTool(info.baseUrl, hub, sessL1.id, "nous_knowledge_search", {
      query: "CrossScopeNeedle42",
      scope: "all",
    });
    expect(allRes.isError).toBe(false);
    const allData = allRes.data as { knowledgeHits: Array<{ name: string }> };
    expect(allData.knowledgeHits.map((h) => h.name).sort()).toEqual([
      "env/beta-secret-marker",
      "map/ops-marker",
    ]);

    const l0AllRes = await callMcpTool(info.baseUrl, hub, sessL0.id, "nous_knowledge_search", {
      query: "CrossScopeNeedle42",
      scope: "all",
    });
    expect(l0AllRes.isError).toBe(true);
    expect(l0AllRes.text).toContain("FORBIDDEN_BY_L0_POLICY");
  });

  it("AC3: zero-friction MCP ergonomics for nous_memory_read compact keys and nous_knowledge_load_skill aliases, query slicing, and didYouMean", async () => {
    const dir = makeDir("nous-kv2-ac3");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "kv2-ac3-token",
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

    // Seed a multi-section, multi-reference skill
    const skillDir = join(dir, "knowledge", "global", "skills", "deploy-playbook");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: deploy-playbook",
        "description: Deployment and canary rollback guide",
        "---",
        "# Overview",
        "General intro section. " + "x".repeat(3000),
        "",
        "## Canary Rollback",
        "Run `nous rollback --canary` immediately on error spike.",
        "",
        "## Database Migrations",
        "Always run online migrations first. " + "y".repeat(3000),
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(skillDir, "references", "canary-checklist.md"),
      "# Canary Checklist\nVerify P99 latency and canary rollback triggers before promotion.\n",
      "utf-8",
    );
    writeFileSync(
      join(skillDir, "references", "db-tuning.md"),
      "# DB Tuning\nAdjust shared_buffers and work_mem.\n",
      "utf-8",
    );

    const info = await hub.start();
    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Node 1",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-1",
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
    const bot = hub.orchestrator.createBot({
      name: "Ergonomics Bot",
      slug: "ergo-bot",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "default",
      permissionPolicy: "L1",
      enabledSkills: ["*"],
      skillPacks: ["backend"],
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    await hub.knowledge.upsertMemoryCard({
      scope: "global",
      category: "env",
      key: "test-card",
      summary: "Global env card for ergonomics test",
      content: "Ergonomics card body.",
    });
    await hub.knowledge.upsertMemoryCard({
      scope: "pack",
      scopeSlug: "backend",
      category: "env",
      key: "pack-db",
      summary: "Backend pack DB info",
      content: "Backend pack DB body.",
    });

    // 1. nous_memory_read({ scope: "global", key: "env/test-card" }) succeeds and increments hitCount
    const r1 = await callMcpTool(info.baseUrl, hub, sess.id, "nous_memory_read", {
      scope: "global",
      key: "env/test-card",
    });
    expect(r1.isError).toBe(false);
    expect((r1.data as { found: boolean; card: { hitCount: number } }).found).toBe(true);
    expect((r1.data as { card: { hitCount: number } }).card.hitCount).toBe(1);

    // 2. nous_memory_read({ key: "global:env/test-card" }) succeeds and increments hitCount to 2
    const r2 = await callMcpTool(info.baseUrl, hub, sess.id, "nous_memory_read", {
      key: "global:env/test-card",
    });
    expect(r2.isError).toBe(false);
    expect((r2.data as { card: { hitCount: number } }).card.hitCount).toBe(2);

    // 3. nous_memory_read({ key: "pack:backend:env/pack-db" }) succeeds
    const r3 = await callMcpTool(info.baseUrl, hub, sess.id, "nous_memory_read", {
      key: "pack:backend:env/pack-db",
    });
    expect(r3.isError).toBe(false);
    expect((r3.data as { card: { scope: string; key: string } }).card.scope).toBe("pack");

    // 4. nous_knowledge_load_skill accepts aliases: skill, skill_name, skillId
    for (const aliasKey of ["skill", "skill_name", "skillId"] as const) {
      const aliasRes = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_load_skill", {
        [aliasKey]: "deploy-playbook",
      });
      expect(aliasRes.isError).toBe(false);
      expect((aliasRes.data as { found: boolean; name: string }).found).toBe(true);
      expect((aliasRes.data as { name: string }).name).toBe("deploy-playbook");
    }

    // 5. query-sliced loading returns relevant section + matched reference excerpt <= 8192B
    const slicedRes = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_load_skill", {
      skill: "deploy-playbook",
      query: "canary rollback",
    });
    expect(slicedRes.isError).toBe(false);
    const slicedData = slicedRes.data as {
      found: boolean;
      sliced: boolean;
      body: string;
      matchedReferences: Array<{ path: string; excerpt: string }>;
    };
    expect(slicedData.found).toBe(true);
    expect(slicedData.sliced).toBe(true);
    expect(slicedData.body).toContain("Canary Rollback");
    expect(slicedData.matchedReferences.length).toBeGreaterThanOrEqual(1);
    expect(slicedData.matchedReferences.length).toBeLessThanOrEqual(2);
    expect(slicedData.matchedReferences[0]?.path).toContain("canary-checklist.md");
    expect(Buffer.byteLength(slicedRes.text, "utf-8")).toBeLessThanOrEqual(9000);

    // 6. Typo returns found: false + didYouMean suggestions
    const typoRes = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_load_skill", {
      skill: "deploy-playbok",
    });
    expect(typoRes.isError).toBe(false);
    const typoData = typoRes.data as { found: boolean; didYouMean: string[] };
    expect(typoData.found).toBe(false);
    expect(typoData.didYouMean).toContain("deploy-playbook");
  });

  it("AC4: enforces pack memory isolation (including L0 containment) and resolves bot.defaultProjectId in MemoryConsolidatorService when session.projectId is null", async () => {
    const dir = makeDir("nous-kv2-ac4");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "kv2-ac4-token",
      allowAutoEnroll: true,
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
        provider: "mock-acp",
        timeoutMs: 5000,
      },
    });
    cleanups.push(() => hub.stop());
    await hub.knowledge.init();
    const info = await hub.start();

    let mockWs: WebSocket | null = null;
    const conn = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-cons",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "session.run_turn") {
          const runId = String(params.runId ?? "");
          const sessionId = String(params.sessionId ?? "");
          setTimeout(() => {
            mockWs?.send(
              JSON.stringify({
                jsonrpc: "2.0",
                priority: "normal",
                method: "session.event",
                params: {
                  sessionId,
                  runId,
                  generation: 1,
                  seq: 1,
                  timestamp: Date.now(),
                  event: {
                    type: "done",
                    finalText: JSON.stringify({
                      ops: [
                        {
                          op: "upsert",
                          scope: "project",
                          category: "env",
                          key: "default-project-resolved",
                          summary: "Consolidated via bot.defaultProjectId fallback",
                          content: "Project scope resolved even when session.projectId was null.",
                        },
                      ],
                    }),
                  },
                },
              }),
            );
          }, 15);
          return { accepted: true };
        }
        return { ok: true };
      },
    });
    mockWs = conn.ws;

    const project = hub.orchestrator.createProject({
      name: "Fallback Project",
      nodeId: "node-cons",
      repoPath: join(dir, "repo-fb"),
      defaultBranch: "main",
    });
    const subscribedBot = hub.orchestrator.createBot({
      name: "Subscribed Bot",
      slug: "sub-bot",
      defaultNodeId: "node-cons",
      defaultProvider: "mock-acp",
      defaultModel: "default",
      defaultProjectId: project.id,
      permissionPolicy: "L1",
      skillPacks: ["data-pack"],
      homeDir: dir,
    });
    const unsubscribedL0Bot = hub.orchestrator.createBot({
      name: "Unsubscribed L0",
      slug: "unsub-l0",
      defaultNodeId: "node-cons",
      defaultProvider: "mock-acp",
      defaultModel: "default",
      permissionPolicy: "L0",
      skillPacks: [],
      homeDir: dir,
    });

    await hub.knowledge.upsertMemoryCard({
      scope: "pack",
      scopeSlug: "data-pack",
      category: "map",
      key: "warehouse-schema",
      summary: "Data warehouse table mapping",
      content: "Events table partitioned by utc_day.",
    });

    const subSess = hub.orchestrator.createSession({
      botId: subscribedBot.id,
      // Explicitly NO session.projectId! Must fall back to bot.defaultProjectId
      projectId: undefined,
    });
    expect(subSess.projectId).toBeNull();
    const unsubL0Sess = hub.orchestrator.createSession({ botId: unsubscribedL0Bot.id });

    // 1. Subscribed bot sees data-pack card; unsubscribed L0 bot does NOT see it and is blocked on direct read
    const subList = await callMcpTool(info.baseUrl, hub, subSess.id, "nous_memory_read", {
      scope: "all",
    });
    expect(subList.isError).toBe(false);
    expect((subList.data as { cards: Array<{ key: string }> }).cards.map((c) => c.key)).toContain(
      "warehouse-schema",
    );

    const unsubList = await callMcpTool(info.baseUrl, hub, unsubL0Sess.id, "nous_memory_read", {
      scope: "all",
    });
    expect(unsubList.isError).toBe(false);
    expect(
      (unsubList.data as { cards: Array<{ key: string }> }).cards.map((c) => c.key),
    ).not.toContain("warehouse-schema");

    const l0BlockedPack = await callMcpTool(info.baseUrl, hub, unsubL0Sess.id, "nous_memory_read", {
      key: "pack:data-pack:map/warehouse-schema",
    });
    expect(l0BlockedPack.isError).toBe(true);
    expect(l0BlockedPack.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // 2. MemoryConsolidatorService resolves bot.defaultProjectId and writes the project-scoped card!
    const consolidateRes = await hub.app.request("/api/v1/knowledge/memory/consolidate", {
      method: "POST",
      headers: {
        authorization: "Bearer kv2-ac4-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ sessionId: subSess.id, reason: "manual" }),
    });
    expect(consolidateRes.status).toBe(200);
    const { run } = (await consolidateRes.json()) as {
      run: { status: string; projectId: string | null };
    };
    expect(run.status).toBe("succeeded");
    expect(run.projectId).toBe(project.id);
    const written = hub.knowledge.readMemoryCard({
      scope: "project",
      scopeSlug: "fallback-project",
      category: "env",
      key: "default-project-resolved",
    });
    expect(written).not.toBeNull();
    expect(written?.summary).toContain("bot.defaultProjectId");
  });

  it("AC5: injects Per-Turn JIT Recall (<turn_recall>) on Turn 1 & Turn 2+ via ephemeralContext without mutating systemPrompt, deduplicates unchanged cards on Turn 3, intercepts tool_result errors into <known_pitfall_hints>, and redacts secrets", async () => {
    const dir = makeDir("nous-kv2-ac5");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: "kv2-ac5-token",
      allowAutoEnroll: true,
      outboxPollMs: 40,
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

    // Seed a skill with triggers (injectMode: "summary")
    const skillDir = join(dir, "knowledge", "global", "skills", "k8s-canary");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: k8s-canary",
        "description: Kubernetes canary rollout verification",
        "triggers:",
        "  keywords:",
        "    - canary-rollout",
        "  injectMode: summary",
        "---",
        "# K8s Canary",
        "Check pod readiness probes and error budget before promoting traffic.",
      ].join("\n"),
      "utf-8",
    );

    // Seed memory cards: one recallable by keyword, one reactive pitfall with errorRegex
    await hub.knowledge.upsertMemoryCard({
      scope: "global",
      category: "env",
      key: "staging-canary-cluster",
      summary: "Staging canary cluster context and namespace",
      content: "Use context staging-eu-west and namespace canary-prod for canary-rollout checks.",
      triggers: { keywords: ["canary-rollout"] },
      updatedAt: "2026-12-28",
      verifiedAt: "2026-12-28",
    });
    await hub.knowledge.upsertMemoryCard({
      scope: "global",
      category: "pitfall",
      key: "bwrap-apparmor-uidmap",
      summary: "Ubuntu AppArmor blocks unprivileged bwrap user namespaces",
      content: "Disable bwrap or fallback to unsandboxed runner when AppArmor denies uid map.",
      triggers: {
        errorRegex: ["bwrap:\\s*setting up uid map"],
      },
      updatedAt: "2026-12-29",
      verifiedAt: "2026-12-29",
    });

    const info = await hub.start();
    const dispatchedTurns: Array<Record<string, unknown>> = [];

    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-jit",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "session.run_turn") {
          dispatchedTurns.push(params);
          return { accepted: true };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "JIT Root Bot",
      slug: "jit-bot",
      defaultNodeId: "node-jit",
      defaultProvider: "mock-acp",
      defaultModel: "default",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const rootSess = hub.orchestrator.createSession({ botId: bot.id, title: "Root Session" });

    // --- Turn 1: Root session receives <turn_recall> via ephemeralContext ---
    const t1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "jit_t1",
      sessionId: rootSess.id,
      cwd: dir,
      userPrompt: "Please inspect canary-rollout status in staging.",
    });
    const turn1Rpc = await waitFor(() => dispatchedTurns[0]);
    const turn1SysPrompt = String(turn1Rpc.systemPrompt ?? "");
    const turn1Ephemeral = String(turn1Rpc.ephemeralContext ?? "");
    expect(turn1Ephemeral).toContain("<turn_recall>");
    expect(turn1Ephemeral).toContain("<recalled_memories>");
    expect(turn1Ephemeral).toContain("staging-canary-cluster");
    expect(turn1Ephemeral).toContain("<recommended_skills>");
    expect(turn1Ephemeral).toContain("k8s-canary");
    expect(turn1Ephemeral).toContain("readiness probes"); // injectMode: summary inlined!
    expect(Buffer.byteLength(turn1Ephemeral, "utf-8")).toBeLessThanOrEqual(
      PER_TURN_RECALL_MAX_BYTES,
    );
    expect(turn1SysPrompt).not.toContain("<turn_recall>");

    // Mid-turn failing tool_result (contains a dynamically constructed fake secret + bwrap error)
    const fakeSecret = ["ghp", "abcdef1234567890abcdef1234567890abcd"].join("_");
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "tool_end",
        callId: "call_err_1",
        output: `bwrap: setting up uid map: Permission denied (leaked ${fakeSecret})`,
        isError: true,
        durationMs: 12,
      },
    });
    // Intentional cancellation error MUST NOT queue a pitfall hint
    const statsBeforeCancel = hub.getPitfallInterceptorStats();
    expect(statsBeforeCancel.pitfallHintsQueued).toBe(1);
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "tool_end",
        callId: "call_cancel_1",
        output: "Task cancelled by user (SIGTERM): bwrap: setting up uid map",
        isError: true,
        durationMs: 10,
      },
    });
    expect(hub.getPitfallInterceptorStats().pitfallHintsQueued).toBe(1);

    // Complete Turn 1
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Checked canary status." },
    });

    // --- Turn 2: Receives drained <known_pitfall_hints>, does NOT re-inject unchanged staging-canary-cluster, and NEVER mutates systemPrompt ---
    const t2 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "jit_t2",
      sessionId: rootSess.id,
      cwd: dir,
      userPrompt: "Retry canary-rollout check now.",
    });
    const turn2Rpc = await waitFor(() => dispatchedTurns[1]);
    const turn2SysPrompt = String(turn2Rpc.systemPrompt ?? "");
    const turn2Ephemeral = String(turn2Rpc.ephemeralContext ?? "");
    expect(turn2SysPrompt).toBe(turn1SysPrompt);
    expect(turn2Ephemeral).toContain("<known_pitfall_hints>");
    expect(turn2Ephemeral).toContain("[KNOWN_PITFALL_HINT: global:pitfall/bwrap-apparmor-uidmap]");
    expect(turn2Ephemeral).not.toContain(fakeSecret);
    // Already-injected unchanged card MUST NOT be re-injected on Turn 2/3!
    expect(turn2Ephemeral).not.toContain("staging-canary-cluster");

    // Complete Turn 2
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Retried cleanly." },
    });

    // --- Turn 3: Pitfall hint was one-shot (drained), and updating the memory card's updatedAt allows fresh recall ---
    await hub.knowledge.upsertMemoryCard({
      scope: "global",
      category: "env",
      key: "staging-canary-cluster",
      summary: "Updated staging canary cluster namespace",
      content: "Switched to namespace canary-v2 for canary-rollout.",
      triggers: { keywords: ["canary-rollout"] },
      updatedAt: "2026-12-30",
      verifiedAt: "2026-12-30",
    });
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "jit_t3",
      sessionId: rootSess.id,
      cwd: dir,
      userPrompt: "Check canary-rollout again.",
    });
    const turn3Rpc = await waitFor(() => dispatchedTurns[2]);
    const turn3Ephemeral = String(turn3Rpc.ephemeralContext ?? "");
    expect(turn3Ephemeral).not.toContain("<known_pitfall_hints>");
    expect(turn3Ephemeral).toContain("staging-canary-cluster");
    expect(turn3Ephemeral).toContain("canary-v2");
  });
});
