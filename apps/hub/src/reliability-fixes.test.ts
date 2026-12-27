import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer, type HubLifecycleLaunchRequest } from "./index.js";

const cleanupHubs: HubServer[] = [];
const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const hub of cleanupHubs.splice(0)) {
    await hub.stop().catch(() => undefined);
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("@nous/hub reliability fixes (retry tail, lifecycle active-session guard, stable MCP token & hmacSecret)", () => {
  it("Fix 1: POST /api/v1/jobs/:id/retry submits the true failed turn prompt on sessions with >150 events and >100 tool events in the failed turn", async () => {
    const dir = makeTempDir("nous-fix1-retry-");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_fix1_token",
      outboxPollMs: 60_000,
    });
    cleanupHubs.push(hub);
    const { baseUrl } = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-fix1",
      name: "Node Fix1",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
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
    const bot = hub.orchestrator.createBot({
      name: "retry-bot",
      defaultNodeId: "node-fix1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // Turn 1: early prompt + 20 tool events + done (events ~1..42)
    const t1 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-t1",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "ANCIENT TURN 1 PROMPT - MUST NEVER BE REPLAYED",
    });
    for (let i = 0; i < 20; i += 1) {
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: t1.runId,
        generation: t1.generation,
        event: { type: "tool_start", callId: `t1_c${i}`, name: "read_file", input: { i } },
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: t1.runId,
        generation: t1.generation,
        event: { type: "tool_end", callId: `t1_c${i}`, output: "ok", isError: false, durationMs: 5 },
      });
    }
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Turn 1 done" },
    });

    // Turn 2: second early prompt + 25 tool events + done (pushes total past 90 events)
    const t2 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-t2",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "ANCIENT TURN 2 PROMPT - MUST NEVER BE REPLAYED",
    });
    for (let i = 0; i < 25; i += 1) {
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: t2.runId,
        generation: t2.generation,
        event: { type: "tool_start", callId: `t2_c${i}`, name: "read_file", input: { i } },
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: t2.runId,
        generation: t2.generation,
        event: { type: "tool_end", callId: `t2_c${i}`, output: "ok", isError: false, durationMs: 5 },
      });
    }
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Turn 2 done" },
    });

    // Turn 3: true failed turn with >110 tool events (>220 events in Turn 3 alone; total >310 events!)
    const t3 = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "req-t3",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "TRUE FAILED TURN 3 PROMPT - RETRY THIS EXACT TURN",
    });
    for (let i = 0; i < 115; i += 1) {
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: t3.runId,
        generation: t3.generation,
        event: { type: "tool_start", callId: `t3_c${i}`, name: "run_command", input: { step: i } },
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: sess.id,
        runId: t3.runId,
        generation: t3.generation,
        event: { type: "tool_end", callId: `t3_c${i}`, output: "ok", isError: false, durationMs: 4 },
      });
    }
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t3.runId,
      generation: t3.generation,
      event: {
        type: "error",
        code: "ACP_TURN_FAILED",
        message: "upstream timeout after 115 tool calls",
        retryable: true,
      },
    });

    const totalEvents = hub.orchestrator.listSessionEvents(sess.id, { limit: 2000 }).length;
    expect(totalEvents).toBeGreaterThan(300);

    const retryRes = await fetch(`${baseUrl}/api/v1/jobs/${encodeURIComponent(t3.jobId)}/retry`, {
      method: "POST",
      headers: { authorization: `Bearer ${hub.apiToken}` },
    });
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as { ok: boolean; runId: string; retriedVia: string };
    expect(retryBody.ok).toBe(true);
    expect(retryBody.retriedVia).toBe("session");

    const tailEvents = hub.orchestrator.listSessionEvents(sess.id, { tail: 5 });
    const retriedUserMsg = [...tailEvents].reverse().find((ev) => ev.kind === "user_msg");
    expect((retriedUserMsg?.payload as { text?: string } | undefined)?.text).toBe(
      "TRUE FAILED TURN 3 PROMPT - RETRY THIS EXACT TURN",
    );
  });

  it("Fix 2B: nous_lifecycle_manage and /api/v1/lifecycle/* reject with ACTIVE_SESSIONS_RUNNING when sibling sessions are active unless force=true", async () => {
    const dir = makeTempDir("nous-fix2b-lifecycle-");
    const launched: HubLifecycleLaunchRequest[] = [];
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_fix2b_token",
      lifecycleResumeDelayMs: 0,
      outboxPollMs: 60_000,
      lifecycleLauncher: async (req) => {
        launched.push(req);
        return { detached: true, runnerPid: 42424, strategy: "direct" };
      },
    });
    cleanupHubs.push(hub);
    const { baseUrl } = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-fix2b",
      name: "Node Fix2B",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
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
    const maintBot = hub.orchestrator.createBot({
      name: "maint-guard-bot",
      defaultNodeId: "node-fix2b",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
      permissionPolicy: "L1",
      toolGroups: ["core", "lifecycle"],
      approvalRules: {
        ruleOverrides: {
          "hub_tool:nous_lifecycle_manage": "allow_l1",
        },
      },
    });
    const callerSess = hub.orchestrator.createSession({ botId: maintBot.id, title: "Caller Ops" });
    const siblingSess = hub.orchestrator.createSession({
      botId: maintBot.id,
      title: "Active Migration Work",
    });

    // Put BOTH callerSess (self) and siblingSess into active states
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(callerSess.id);
    hub.coreDb.db
      .prepare("UPDATE sessions SET status = 'running' WHERE id = ?")
      .run(siblingSess.id);

    // 1. MCP `restart` rejects with ACTIVE_SESSIONS_RUNNING and lists sibling details
    const mcpRestartBlocked = await hub.tools.invokeTool(callerSess.id, "nous_lifecycle_manage", {
      action: "restart",
      target: "all",
    });
    expect(mcpRestartBlocked.ok).toBe(false);
    expect(mcpRestartBlocked.error).toContain("ACTIVE_SESSIONS_RUNNING");
    expect(mcpRestartBlocked.error).toContain(siblingSess.id);
    expect(mcpRestartBlocked.error).toContain("Active Migration Work");
    expect(mcpRestartBlocked.error).toContain("status=running");
    expect(launched).toHaveLength(0);

    // 2. MCP `upgrade` also rejects with ACTIVE_SESSIONS_RUNNING
    const mcpUpgradeBlocked = await hub.tools.invokeTool(callerSess.id, "nous_lifecycle_manage", {
      action: "upgrade",
      fromRelease: "v0.9.9",
      target: "all",
    });
    expect(mcpUpgradeBlocked.ok).toBe(false);
    expect(mcpUpgradeBlocked.error).toContain("ACTIVE_SESSIONS_RUNNING");
    expect(launched).toHaveLength(0);

    // 3. REST `POST /api/v1/lifecycle/restart` returns 409 with structured activeSessions array
    const restBlocked = await fetch(`${baseUrl}/api/v1/lifecycle/restart`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ target: "hub", reportSessionId: callerSess.id }),
    });
    expect(restBlocked.status).toBe(409);
    const restBlockedJson = (await restBlocked.json()) as {
      error: string;
      activeSessions: Array<{ id: string; title: string | null; status: string }>;
    };
    expect(restBlockedJson.error).toBe("ACTIVE_SESSIONS_RUNNING");
    expect(restBlockedJson.activeSessions).toEqual([
      expect.objectContaining({
        id: siblingSess.id,
        title: "Active Migration Work",
        status: "running",
      }),
    ]);

    // 4. MCP `force: true` bypasses the guard and succeeds
    const mcpForced = await hub.tools.invokeTool(callerSess.id, "nous_lifecycle_manage", {
      action: "restart",
      target: "hub",
      force: true,
    });
    expect(mcpForced.ok).toBe(true);
    expect(launched).toHaveLength(1);

    // 5. When sibling transitions to idle (even while callerSess itself is still running), restart succeeds without force
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(siblingSess.id);
    const mcpNoSibling = await hub.tools.invokeTool(callerSess.id, "nous_lifecycle_manage", {
      action: "upgrade",
      fromRelease: "v0.9.9",
      target: "all",
    });
    expect(mcpNoSibling.ok).toBe(true);
    expect(launched).toHaveLength(2);
  });

  it("Fix 3: stabilizes per-session MCP Bearer token across consecutive turns and persists hub_hmac_secret across file-backed Hub restarts", async () => {
    const dir = makeTempDir("nous-fix3-mcp-token-");
    const dbPath = join(dir, "hub.sqlite");

    // Start Hub #1 WITHOUT explicit hmacSecret
    const hub1 = new HubServer({
      dbPath,
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_fix3_token",
      lifecycleResumeDelayMs: 0,
    });
    cleanupHubs.push(hub1);
    await hub1.start();

    hub1.orchestrator.upsertNode({
      id: "node-fix3",
      name: "Node Fix3",
      platform: "linux",
      arch: "x64",
      publicKey: "pk",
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
    const bot = hub1.orchestrator.createBot({
      name: "mcp-stable-bot",
      defaultNodeId: "node-fix3",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: dir,
    });
    const sess = hub1.orchestrator.createSession({ botId: bot.id });

    // Consecutive calls to buildSessionMcpConfig return the exact same Authorization Bearer token
    const cfg1 = hub1.buildSessionMcpConfig(sess.id);
    await new Promise((r) => setTimeout(r, 25));
    const cfg2 = hub1.buildSessionMcpConfig(sess.id);
    expect(cfg1.type).toBe("http");
    expect(cfg2.type).toBe("http");
    if (cfg1.type !== "http" || cfg2.type !== "http") {
      throw new Error("Expected HTTP MCP config");
    }
    expect(cfg1.headers).toEqual(cfg2.headers);

    const authHeader = cfg1.headers.find((h) => h.name === "authorization")?.value ?? "";
    expect(authHeader.startsWith("Bearer ")).toBe(true);
    const preRestartToken = authHeader.slice("Bearer ".length);
    expect(hub1.tools.verifySessionToken(sess.id, preRestartToken)).toBe(true);

    // Explicit short ttlMs still bypasses the 24h cache for backward compatibility
    const shortExpiredToken = hub1.tools.signSessionToken(sess.id, -1000);
    expect(shortExpiredToken).not.toBe(preRestartToken);
    expect(hub1.tools.verifySessionToken(sess.id, shortExpiredToken)).toBe(false);

    // Verify hub_hmac_secret was persisted into SQLite schema_meta
    const metaRow1 = hub1.coreDb.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'hub_hmac_secret'")
      .get() as { value?: string } | undefined;
    expect(typeof metaRow1?.value).toBe("string");
    expect((metaRow1?.value ?? "").length).toBeGreaterThan(10);

    await hub1.stop();

    // Restart Hub #2 on the SAME SQLite DB without explicit hmacSecret
    const hub2 = new HubServer({
      dbPath,
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_fix3_token",
      lifecycleResumeDelayMs: 0,
    });
    cleanupHubs.push(hub2);
    const info2 = await hub2.start();

    const metaRow2 = hub2.coreDb.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'hub_hmac_secret'")
      .get() as { value?: string } | undefined;
    expect(metaRow2?.value).toBe(metaRow1?.value);

    // Pre-restart MCP session token MUST still verify cleanly after Hub restart!
    expect(hub2.tools.verifySessionToken(sess.id, preRestartToken)).toBe(true);

    // Live HTTP MCP request using the pre-restart Bearer token succeeds on restarted Hub #2
    const mcpRes = await fetch(`${info2.baseUrl}/mcp/v1/sessions/${encodeURIComponent(sess.id)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${preRestartToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as { result?: { tools?: unknown[] } };
    expect(Array.isArray(mcpJson.result?.tools)).toBe(true);
  });
});
