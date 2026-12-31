import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Hub ControlledToolGateway: non-cacheable redlines, in-memory allow_session & deprecated governance stubs", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  it("enforces non-cacheable nous_channel_send redline, caches regular confirm tools in-memory per session, and serves deprecated stubs cleanly", async () => {
    const dir = makeDir("nous-hub-redlines");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "nous_hub_redlines_token",
      outboxPollMs: 40,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => hub.stop());
    await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-hub-r1",
      name: "Hub Redline Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-r1",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });

    const bot = hub.orchestrator.createBot({
      id: "bot-r1",
      name: "RedlineBot",
      defaultNodeId: "node-hub-r1",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: dir,
      permissionMode: "full_access",
    });
    const sessA = hub.orchestrator.createSession({ botId: bot.id, title: "Session A" });
    const sessB = hub.orchestrator.createSession({ botId: bot.id, title: "Session B" });

    let channelSentCount = 0;
    hub.channels.register({
      id: "mock-ch",
      capabilities: {
        streamingEdit: false,
        richCards: false,
        interactiveButtons: false,
        threads: false,
        attachments: false,
        recall: true,
        maxMessageBytes: 4000,
      },
      async start() {},
      async stop() {},
      async send() {
        channelSentCount++;
        return { externalMessageId: `msg-${channelSentCount}` };
      },
    });

    const approvals: Array<{
      approvalId: string;
      sessionId: string;
      matchedRule?: string;
      denyAllowSession?: boolean;
    }> = [];
    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        approvals.push(evt.payload as (typeof approvals)[number]);
      }
    });
    cleanups.push(unsub);

    // 1. nous_channel_send is a non-bypassable redline even under full_access: allow_session MUST NOT cache
    const send1 = hub.tools.invokeTool(sessA.id, "nous_channel_send", {
      channelId: "mock-ch",
      conversationKey: "conv-1",
      markdown: "First message",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      matchedRule: "hub_tool:nous_channel_send",
      denyAllowSession: true,
    });
    hub.orchestrator.resolveApproval({
      approvalId: approvals[0]!.approvalId,
      sessionId: sessA.id,
      decision: "allow_session",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await send1).ok).toBe(true);
    expect(channelSentCount).toBe(1);

    const send2 = hub.tools.invokeTool(sessA.id, "nous_channel_send", {
      channelId: "mock-ch",
      conversationKey: "conv-1",
      markdown: "Second message",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(2);
    hub.orchestrator.resolveApproval({
      approvalId: approvals[1]!.approvalId,
      sessionId: sessA.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await send2).ok).toBe(true);
    expect(channelSentCount).toBe(2);

    // 2. Cacheable confirm tool uses per-session in-memory Set (allow_tree coerces to allow_session, never leaks to sessB)
    let confirmRuns = 0;
    hub.tools.registerTool(
      {
        name: "cacheable_confirm_tool",
        description: "Cacheable confirm tool",
        access: "confirm",
        inputSchema: { type: "object", properties: {} },
      },
      async () => {
        confirmRuns++;
        return { ok: true };
      },
    );

    const c1 = hub.tools.invokeTool(sessA.id, "cacheable_confirm_tool", {});
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(3);
    hub.orchestrator.resolveApproval({
      approvalId: approvals[2]!.approvalId,
      sessionId: sessA.id,
      decision: "allow_tree",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await c1).ok).toBe(true);
    expect(confirmRuns).toBe(1);

    // Same session hits in-memory cache
    const c2 = await hub.tools.invokeTool(sessA.id, "cacheable_confirm_tool", {});
    expect(c2.ok).toBe(true);
    expect(confirmRuns).toBe(2);
    expect(approvals).toHaveLength(3);

    // Separate session is isolated -> still prompts
    const cB = hub.tools.invokeTool(sessB.id, "cacheable_confirm_tool", {});
    await new Promise((r) => setTimeout(r, 30));
    expect(approvals).toHaveLength(4);
    hub.orchestrator.resolveApproval({
      approvalId: approvals[3]!.approvalId,
      sessionId: sessB.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await cB).ok).toBe(false);

    // 3. Deprecated REST endpoints degrade gracefully
    const headers = { Authorization: "Bearer nous_hub_redlines_token" };
    const grantsRes = await fetch(`${hub.baseUrl}/api/v1/approval-grants`, { headers });
    expect(grantsRes.status).toBe(200);
    expect(await grantsRes.json()).toEqual({ grants: [], deprecated: true });

    const delGrantRes = await fetch(`${hub.baseUrl}/api/v1/approval-grants/g_old`, {
      method: "DELETE",
      headers,
    });
    expect(delGrantRes.status).toBe(200);
    expect(await delGrantRes.json()).toMatchObject({ ok: true, deprecated: true });

    const rulesRes = await fetch(`${hub.baseUrl}/api/v1/bots/${bot.id}/approval-rules`, { headers });
    expect(rulesRes.status).toBe(410);
    expect(await rulesRes.json()).toMatchObject({ deprecated: true });

    const simRes = await fetch(`${hub.baseUrl}/api/v1/bots/${bot.id}/policy/simulate`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "bash", command: "ls" }),
    });
    expect(simRes.status).toBe(410);
    expect(await simRes.json()).toMatchObject({ deprecated: true });
  });
});
