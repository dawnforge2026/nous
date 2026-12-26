import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeWebhookSignature, WebhookChannelAdapter } from "@nous/channel-webhook";
import { HubServer } from "./hub-server.js";

describe("PR #14 Hub hardening (P0-1 defaultUseSandbox, P1-1 bot.slug API, P1-3 webhook 400, P1-4 MCP notifications)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    delete process.env.NOUS_DEFAULT_USE_SANDBOX;
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure remaining teardown steps (hub.stop, rmSync) still run
      }
    }
  });

  it("P0-1: defaults HubServer ACP defaultUseSandbox to false and honors NOUS_DEFAULT_USE_SANDBOX and explicit overrides", async () => {
    const base = join(tmpdir(), `nous-pr14-sandbox-${Date.now()}`);
    cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    // 1. Default HubServer -> defaultUseSandboxEnabled === false
    const hubDefault = new HubServer({
      dbPath: join(base, "hub-default.sqlite"),
      knowledgeDir: join(base, "k-default"),
      port: 0,
      outboxPollMs: 60_000,
    });
    const infoDefault = await hubDefault.start();
    cleanups.push(() => hubDefault.stop());

    expect(hubDefault.defaultUseSandboxEnabled).toBe(false);

    hubDefault.orchestrator.upsertNode({
      id: "node-p01",
      name: "node-p01",
      platform: "linux",
      arch: "x64",
      publicKey: "pub",
      status: "online",
      capabilities: { acpProviders: ["agy-acp"], osSandbox: "bwrap", herdrCore: false, agentBrowser: false, cow: "none" },
      allowedRoots: [base],
    });
    const bot = hubDefault.orchestrator.createBot({
      name: "bot-p01",
      defaultNodeId: "node-p01",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-2.5-pro",
      homeDir: base,
    });
    const sess = hubDefault.orchestrator.createSession({ botId: bot.id });

    // REST submitTurn without explicit useSandbox MUST enqueue useSandbox: false
    const turnRes = await fetch(`${infoDefault.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hubDefault.apiToken}`,
      },
      body: JSON.stringify({ userPrompt: "hello", cwd: base }),
    });
    expect(turnRes.status).toBe(202);
    const outboxRow = hubDefault.coreDb.db
      .prepare("SELECT payload_json FROM outbox_effects WHERE session_id = ? AND effect_type = 'node.run_turn'")
      .get(sess.id) as { payload_json: string };
    expect((JSON.parse(outboxRow.payload_json) as { useSandbox?: boolean }).useSandbox).toBe(false);

    // 2. NOUS_DEFAULT_USE_SANDBOX=true env override flips default to true
    process.env.NOUS_DEFAULT_USE_SANDBOX = "true";
    const hubEnv = new HubServer({
      dbPath: join(base, "hub-env.sqlite"),
      knowledgeDir: join(base, "k-env"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hubEnv.stop());
    expect(hubEnv.defaultUseSandboxEnabled).toBe(true);

    // 3. Explicit constructor option overrides env
    const hubExplicit = new HubServer({
      dbPath: join(base, "hub-explicit.sqlite"),
      knowledgeDir: join(base, "k-explicit"),
      port: 0,
      defaultUseSandbox: false,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hubExplicit.stop());
    expect(hubExplicit.defaultUseSandboxEnabled).toBe(false);
  });

  it("P1-1, P1-3 & P1-4: rejects traversal bot slugs with HTTP 400, maps malformed Webhook JSON to HTTP 400, and silently accepts MCP notifications/* with HTTP 202", async () => {
    const base = join(tmpdir(), `nous-pr14-api-${Date.now()}`);
    cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const webhookSecret = "pr14-webhook-secret";
    const hub = new HubServer({
      dbPath: join(base, "hub.sqlite"),
      knowledgeDir: join(base, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    hub.registerChannel(new WebhookChannelAdapter({ id: "wh-pr14", hmacSecret: webhookSecret }));
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    hub.orchestrator.upsertNode({
      id: "node-api",
      name: "node-api",
      platform: "linux",
      arch: "x64",
      publicKey: "pub",
      status: "online",
      capabilities: { acpProviders: ["agy-acp"], osSandbox: "none", herdrCore: false, agentBrowser: false, cow: "none" },
      allowedRoots: [base],
    });

    // 1. P1-1: POST /api/v1/bots with traversal slug MUST return 400 INVALID_BOT_SLUG
    const badBotRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({
        name: "Evil Bot",
        slug: "../evil",
        defaultNodeId: "node-api",
        defaultProvider: "agy-acp",
        defaultModel: "mock-v1",
        homeDir: base,
      }),
    });
    expect(badBotRes.status).toBe(400);
    const badBotJson = (await badBotRes.json()) as { error?: string };
    expect(badBotJson.error).toBe("INVALID_BOT_SLUG");

    // 2. P1-3: Valid HMAC signature + malformed JSON on webhook ingress MUST return HTTP 400 (NOT 500 or 401)
    const malformedBody = "{broken-json";
    const whRes = await fetch(`${info.baseUrl}/api/v1/webhooks/wh-pr14`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": computeWebhookSignature(malformedBody, webhookSecret),
      },
      body: malformedBody,
    });
    expect(whRes.status).toBe(400);
    const whJson = (await whRes.json()) as { error?: string };
    expect(whJson.error).toBe("INVALID_JSON");

    // 3. P1-4: MCP notifications/* (e.g. notifications/roots/list_changed) silently accepted
    const bot = hub.orchestrator.createBot({
      name: "Good Bot",
      slug: "good-bot",
      defaultNodeId: "node-api",
      defaultProvider: "agy-acp",
      defaultModel: "mock-v1",
      homeDir: base,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // Direct handleMcpJsonRpc returns empty result (never -32601)
    const directNotif = await hub.tools.handleMcpJsonRpc(sess.id, {
      jsonrpc: "2.0",
      method: "notifications/roots/list_changed",
    });
    expect(directNotif.error).toBeUndefined();
    expect(directNotif.result).toEqual({});

    // HTTP MCP endpoint returns 202 Accepted for id-less notifications/*
    const mcpToken = hub.tools.signSessionToken(sess.id);
    const httpNotifRes = await fetch(`${info.baseUrl}/mcp/v1/sessions/${sess.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/roots/list_changed",
      }),
    });
    expect(httpNotifRes.status).toBe(202);
  });
});
