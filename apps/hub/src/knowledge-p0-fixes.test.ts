import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("Knowledge P0 Fixes: Allowlist, Bilingual Search, Skill Alias, Turn 2+ Hot Refresh & Distiller Guard", () => {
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
  }): Promise<{ ws: WebSocket; close: () => Promise<void> }> {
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
      ws.on("error", reject);
    });

    return {
      ws,
      close: () =>
        new Promise<void>((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) return resolve();
          ws.once("close", () => resolve());
          ws.close();
        }),
    };
  }

  it("auto-allows Bot-private skills, syncs enabledSkills on global skill draft approval, wires bilingual search + REST endpoint, and handles skillName alias", async () => {
    const dir = makeDir("nous-know-p0-mcp");
    const knowledgeDir = join(dir, "knowledge");
    const token = "know-p0-test-token";

    mkdirSync(join(knowledgeDir, "global", "skills", "pack-allowed", "references"), {
      recursive: true,
    });
    mkdirSync(join(knowledgeDir, "global", "skills", "global-blocked"), { recursive: true });
    mkdirSync(join(knowledgeDir, "packs"), { recursive: true });

    writeFileSync(
      join(knowledgeDir, "global", "skills", "pack-allowed", "SKILL.md"),
      [
        "---",
        "name: pack-allowed",
        "description: 飞书审批流与 CI 部署排障指南",
        "---",
        "## 企业登录接管",
        "使用浏览器接管检查 cookie 健康状态和 worktree 隔离策略。",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "pack-allowed", "references", "deploy-checklist.md"),
      "# Deploy Checklist\nVerify checksums.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "global-blocked", "SKILL.md"),
      "---\nname: global-blocked\ndescription: Disallowed global skill\n---\nBlocked body\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "packs", "core-pack.json"),
      JSON.stringify({ name: "core-pack", skills: ["pack-allowed"] }, null, 2),
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir,
      apiToken: token,
      port: 0,
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-p0",
      name: "P0 Node",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-p0",
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
      status: "online",
    });

    const restrictedBot = hub.orchestrator.createBot({
      name: "Pack Scoped Bot",
      slug: "pack-scoped-bot",
      defaultNodeId: "node-p0",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
      enabledSkills: [],
      skillPacks: ["core-pack"],
    });
    const sess = hub.orchestrator.createSession({ botId: restrictedBot.id });

    // 1. Propose & approve a Bot-scoped skill draft -> written to bots/pack-scoped-bot/skills/
    //    MUST immediately be visible in listSkillIndex AND loadable via nous_knowledge_load_skill
    //    even though the Bot uses skillPacks without "*"!
    const botDraft = hub.orchestrator.createSkillDraft({
      kind: "skill",
      sourceSession: sess.id,
      title: "bot-own-triage",
      contentMd: [
        "---",
        "name: bot-own-triage",
        "description: Private triage workflow for container memory spikes",
        "---",
        "## Heap Snapshot Steps",
        "Collect heap snapshot before restarting pod.",
      ].join("\n"),
    });
    const botApproveRes = await fetch(`${info.baseUrl}/api/v1/drafts/${botDraft.id}/review`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ approve: true, scope: "bot" }),
    });
    expect(botApproveRes.status).toBe(200);

    const currentBot = hub.orchestrator.getBot(restrictedBot.id)!;
    const botTarget = {
      botId: currentBot.id,
      slug: currentBot.slug,
      name: currentBot.name,
      homeDir: currentBot.homeDir,
      enabledSkills: currentBot.enabledSkills,
      skillPacks: currentBot.skillPacks,
    };
    expect(hub.knowledge.listSkillIndex(botTarget).map((s) => s.name)).toContain("bot-own-triage");

    const loadBotPriv = await callMcpTool(
      info.baseUrl,
      hub,
      sess.id,
      "nous_knowledge_load_skill",
      { name: "bot-own-triage" },
    );
    expect(loadBotPriv.isError).toBe(false);
    expect((loadBotPriv.data as { found: boolean; body: string }).body).toContain(
      "Collect heap snapshot",
    );

    // Global skill outside pack/enabledSkills is STILL rejected
    const loadBlocked = await callMcpTool(
      info.baseUrl,
      hub,
      sess.id,
      "nous_knowledge_load_skill",
      { name: "global-blocked" },
    );
    expect(loadBlocked.isError).toBe(true);
    expect(loadBlocked.text).toContain("FORBIDDEN_SKILL");

    // 2. Propose & approve a GLOBAL skill draft from the restricted Bot ->
    //    MUST auto-add the approved skill slug to restrictedBot.enabledSkills!
    const globalDraft = hub.orchestrator.createSkillDraft({
      kind: "skill",
      sourceSession: sess.id,
      title: "global-new-playbook",
      contentMd: [
        "---",
        "name: global-new-playbook",
        "description: Shared rollback procedure for canary releases",
        "---",
        "# Canary Rollback",
        "Drain canary traffic before reverting image tag.",
      ].join("\n"),
    });
    const globalApproveRes = await fetch(`${info.baseUrl}/api/v1/drafts/${globalDraft.id}/review`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ approve: true, scope: "global" }),
    });
    expect(globalApproveRes.status).toBe(200);

    const refreshedBot = hub.orchestrator.getBot(restrictedBot.id);
    expect(refreshedBot?.enabledSkills).toContain("global-new-playbook");

    // Immediately loadable using `skillName` alias!
    const loadAlias = await callMcpTool(
      info.baseUrl,
      hub,
      sess.id,
      "nous_knowledge_load_skill",
      { skillName: "global-new-playbook" },
    );
    expect(loadAlias.isError).toBe(false);
    expect((loadAlias.data as { found: boolean; body: string }).body).toContain(
      "Drain canary traffic",
    );

    // Missing name & skillName -> INVALID_ARGUMENT (NOT FORBIDDEN_SKILL!)
    const loadMissing = await callMcpTool(
      info.baseUrl,
      hub,
      sess.id,
      "nous_knowledge_load_skill",
      {},
    );
    expect(loadMissing.isError).toBe(true);
    expect(loadMissing.text).toContain("INVALID_ARGUMENT");
    expect(loadMissing.text).not.toContain("FORBIDDEN_SKILL");

    // 3. Bilingual multi-word nous_knowledge_search hits skill bodies, headings, and invariants
    const mcpSearchZh = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_search", {
      query: "浏览器接管 隔离策略",
    });
    expect(mcpSearchZh.isError).toBe(false);
    const zhData = mcpSearchZh.data as {
      skills: Array<{ name: string; score: number }>;
      knowledgeHits: Array<{ kind: string; name: string; score: number }>;
      hits: unknown[];
    };
    expect(zhData.skills.some((s) => s.name === "pack-allowed")).toBe(true);
    expect(zhData.knowledgeHits[0]?.name).toBe("pack-allowed");
    expect(zhData.knowledgeHits[0]?.score).toBeGreaterThan(0);

    // Multi-word EN search matching body of bot-private skill + invariant
    const mcpSearchEn = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_search", {
      query: "heap snapshot container",
    });
    expect(mcpSearchEn.isError).toBe(false);
    const enData = mcpSearchEn.data as {
      skills: Array<{ name: string }>;
      knowledgeHits: Array<{ kind: string; name: string }>;
    };
    expect(enData.skills.some((s) => s.name === "bot-own-triage")).toBe(true);

    const mcpSearchInv = await callMcpTool(info.baseUrl, hub, sess.id, "nous_knowledge_search", {
      query: "secrets tokens credentials",
    });
    expect(mcpSearchInv.isError).toBe(false);
    const invData = mcpSearchInv.data as {
      knowledgeHits: Array<{ kind: string; name: string }>;
    };
    expect(invData.knowledgeHits.some((h) => h.kind === "invariant" && h.name === "inv-no-secrets")).toBe(
      true,
    );

    // 4. REST GET /api/v1/knowledge/search
    const restSearchRes = await fetch(
      `${info.baseUrl}/api/v1/knowledge/search?q=${encodeURIComponent("飞书审批 cookie")}&botId=${encodeURIComponent(restrictedBot.id)}&limit=5`,
      { headers: authHeaders },
    );
    expect(restSearchRes.status).toBe(200);
    const restSearchJson = (await restSearchRes.json()) as {
      query: string;
      hits: Array<{ kind: string; name: string; score: number }>;
    };
    expect(restSearchJson.query).toBe("飞书审批 cookie");
    expect(restSearchJson.hits.length).toBeGreaterThanOrEqual(1);
    expect(restSearchJson.hits[0]?.name).toBe("pack-allowed");

    // Invalid limit returns 400
    const badLimitRes = await fetch(
      `${info.baseUrl}/api/v1/knowledge/search?q=test&limit=0`,
      { headers: authHeaders },
    );
    expect(badLimitRes.status).toBe(400);
  });

  it("hot-refreshes modified SOUL/INVARIANTS on Turn 2+ (combined with Workstream briefMd), injects compact L2 reminder on Turn 10, cleans up hashes on delete, and guards trajectory_distill against killed tasks", async () => {
    const dir = makeDir("nous-know-p0-refresh");
    const knowledgeDir = join(dir, "knowledge");
    const token = "know-refresh-token";

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir,
      apiToken: token,
      port: 0,
      outboxPollMs: 30,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const dispatchedRunTurns: Array<Record<string, unknown>> = [];
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-refresh",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "session.run_turn") {
          dispatchedRunTurns.push(params);
          return { accepted: true };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "Refresh Bot",
      slug: "refresh-bot",
      defaultNodeId: "node-refresh",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });

    await hub.knowledge.writeKnowledgeFile(
      "SOUL.md",
      "# SOUL\nInitial Refresh Bot persona V1.\n",
      { target: { slug: "refresh-bot" } },
    );
    await hub.knowledge.writeKnowledgeFile(
      "bots/refresh-bot/INVARIANTS.md",
      "# INVARIANTS\n\n- [inv-refresh-1] (verified_at: 2026-12-28) Always verify checksums before deploy.\n",
      { target: { slug: "refresh-bot" } },
    );

    const ws = hub.orchestrator.createWorkstream({
      title: "Refresh WS",
      briefMd: "Workstream Brief V1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, workstreamId: ws.id });

    async function runAndFinishTurn(prompt: string): Promise<Record<string, unknown>> {
      const beforeCount = dispatchedRunTurns.length;
      const res = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ userPrompt: prompt, cwd: dir }),
      });
      expect(res.status).toBe(202);
      const receipt = (await res.json()) as { runId: string; generation: number };
      const deadline = Date.now() + 2_000;
      while (dispatchedRunTurns.length <= beforeCount && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(dispatchedRunTurns.length).toBe(beforeCount + 1);
      const dispatched = dispatchedRunTurns[beforeCount]!;
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: receipt.runId,
        generation: receipt.generation,
        event: { type: "done", finalText: `Reply for ${prompt}`, nativeSessionRef: "native-ref-1" },
      });
      return dispatched;
    }

    // Turn 1: fresh session -> NO systemContextUpdate, hash recorded
    const t1 = await runAndFinishTurn("Turn 1");
    expect(t1.systemContextUpdate).toBeUndefined();
    expect(
      (hub as unknown as { sessionKnowledgeHashes: Map<string, string> }).sessionKnowledgeHashes.has(
        sess.id,
      ),
    ).toBe(true);

    // Turn 2: unchanged SOUL/INVARIANTS & briefMd -> NO systemContextUpdate
    const t2 = await runAndFinishTurn("Turn 2");
    expect(t2.systemContextUpdate).toBeUndefined();

    // Edit BOTH bot SOUL.md AND Workstream briefMd -> Turn 3 combines both cleanly!
    await hub.knowledge.writeKnowledgeFile(
      "SOUL.md",
      "# SOUL\nUpdated Refresh Bot persona V2 with strict review discipline.\n",
      { target: { slug: "refresh-bot" } },
    );
    await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ briefMd: "Workstream Brief V2 — enable streaming metrics" }),
    });

    const t3 = await runAndFinishTurn("Turn 3");
    const t3Update = String(t3.systemContextUpdate ?? "");
    expect(t3Update).toContain("Workstream Brief V2 — enable streaming metrics");
    expect(t3Update).toContain("## Updated Soul / Invariants");
    expect(t3Update).toContain("Updated Refresh Bot persona V2");

    // Turns 4..9 unchanged -> NO systemContextUpdate
    for (let turn = 4; turn <= 9; turn++) {
      const dispatched = await runAndFinishTurn(`Turn ${turn}`);
      expect(dispatched.systemContextUpdate).toBeUndefined();
    }

    // Turn 10 unchanged -> compact L2 Hard Invariants reminder (bullet lines only, <= 2048 bytes)
    const t10 = await runAndFinishTurn("Turn 10");
    const t10Update = String(t10.systemContextUpdate ?? "");
    expect(t10Update).toContain("## L2 Hard Invariants Reminder");
    expect(t10Update).toContain("- [inv-refresh-1]");
    expect(t10Update).not.toContain("## Updated Soul / Invariants");
    expect(Buffer.byteLength(t10Update, "utf-8")).toBeLessThanOrEqual(2048);

    // Post-turn trajectory_distill guard: killed background task on Turn 11 does NOT auto-create draft
    const t11Res = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ userPrompt: "Turn 11 killed task", cwd: dir }),
    });
    expect(t11Res.status).toBe(202);
    const t11Receipt = (await t11Res.json()) as { runId: string; generation: number };
    const t11Deadline = Date.now() + 2_000;
    while (dispatchedRunTurns.length < 11 && Date.now() < t11Deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t11Receipt.runId,
      generation: t11Receipt.generation,
      event: { type: "tool_start", callId: "bg-dev", name: "run_command", input: { command: "pnpm dev" } },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t11Receipt.runId,
      generation: t11Receipt.generation,
      event: { type: "tool_start", callId: "kill-1", name: "manage_task", input: { Action: "kill", TaskId: "bg-dev" } },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t11Receipt.runId,
      generation: t11Receipt.generation,
      event: { type: "tool_end", callId: "kill-1", output: "Killed task", isError: false, durationMs: 10 },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t11Receipt.runId,
      generation: t11Receipt.generation,
      event: {
        type: "tool_end",
        callId: "bg-dev",
        output: "exit_code: -1 Command terminated by signal SIGTERM",
        isError: true,
        durationMs: 250,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t11Receipt.runId,
      generation: t11Receipt.generation,
      event: { type: "done", finalText: "Stopped dev server cleanly.", nativeSessionRef: "native-ref-1" },
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(hub.orchestrator.listSkillDrafts()).toHaveLength(0);

    // Deleting session cleans up sessionKnowledgeHashes
    const delRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(
      (hub as unknown as { sessionKnowledgeHashes: Map<string, string> }).sessionKnowledgeHashes.has(
        sess.id,
      ),
    ).toBe(false);
  });
});
