import http from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { createBlindRelayServer } from "@nous/cloud-relay";
import { TaskTraceResponseSchema } from "@nous/protocol";
import { HubServer } from "./hub-server.js";
import { isCallbackUrlUnreachableAcrossRelay } from "./services/federation.js";

describe("@nous/hub Wave B4: Cross-Hub Federation REST API, Scoped Callback Wakeup & MCP Tool", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function startHub() {
    const dir = makeTempDir("nous-wave-b4-hub");
    const token = "wave-b4-admin-token-123456";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 60_000,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    hub.orchestrator.upsertNode({
      id: "node-b4",
      name: "Coordinator Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-b4",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    const bot = hub.orchestrator.createBot({
      name: "CoordBot",
      defaultNodeId: "node-b4",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });
    const readOnlyBot = hub.orchestrator.createBot({
      name: "ReadOnlyBot",
      defaultNodeId: "node-b4",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L0",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });
    return { hub, baseUrl: started.baseUrl, token, bot, readOnlyBot, dir };
  }

  async function mcpRpc(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
  ) {
    const mcpToken = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      result?: {
        isError?: boolean;
        tools?: Array<{ name: string }>;
        content?: Array<{ text: string }>;
      };
      error?: unknown;
    };
  }

  it("registers external delegation, enforces scoped callback auth (401 on bad/admin token), wakes parent idempotently, and exposes records in /api/v1/traces/:rootSessionId", async () => {
    const { hub, baseUrl, token, bot } = await startHub();
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Wave B4 Parent" });

    // Owner endpoints reject unauthenticated calls
    const unauthCreate = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}/external-delegations`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          targetHubLabel: "Maintainer Hub",
          targetBotName: "MaintainerBot",
          remoteSessionId: "remote_unauth",
          title: "Should fail",
        }),
      },
    );
    expect(unauthCreate.status).toBe(401);

    // Register external delegation with owner auth
    const createRes = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}/external-delegations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          targetHubLabel: "Maintainer Hub",
          targetProfile: "oss",
          targetBotName: "MaintainerBot",
          remoteSessionId: "sess_remote_101",
          remoteHubUrl: "https://maintainer.example.com",
          title: "Implement federation track",
          branchName: "feat/federation",
          wakePolicy: "immediate",
          wakeParentOnComplete: true,
        }),
      },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      externalDelegationId: string;
      callbackUrl: string;
      callbackToken: string;
      delegation: { id: string; status: string; targetHubLabel: string };
    };
    expect(created.externalDelegationId).toMatch(/^extdel_/);
    expect(created.callbackToken).toMatch(/^extcb_/);
    expect(created.callbackUrl).toBe(
      `${baseUrl}/api/v1/federation/callbacks/${encodeURIComponent(created.externalDelegationId)}`,
    );

    // 1. Callback without token -> 401
    const noTokenCb = await fetch(created.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "running", stepCount: 2 }),
    });
    expect(noTokenCb.status).toBe(401);

    // 2. Callback with wrong token -> 401
    const badTokenCb = await fetch(created.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer extcb_invalid_token_value",
      },
      body: JSON.stringify({ status: "running", stepCount: 2 }),
    });
    expect(badTokenCb.status).toBe(401);

    // 3. Callback with Hub ADMIN token -> MUST STILL BE 401 (strictly scoped callback-token auth ONLY!)
    const adminTokenCb = await fetch(created.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ status: "running", stepCount: 2 }),
    });
    expect(adminTokenCb.status).toBe(401);

    // 4. Valid per-delegation callback token updates progress without waking parent yet
    const syntheticGhToken = ["ghp", "_secret1234567890abcdef"].join("");
    const progressCb = await fetch(created.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${created.callbackToken}`,
      },
      body: JSON.stringify({
        status: "running",
        stepCount: 6,
        summary: `Running build with ${syntheticGhToken}`,
      }),
    });
    expect(progressCb.status).toBe(200);
    const progressBody = (await progressCb.json()) as {
      ok: boolean;
      wokeParent: boolean;
      delegation: { stepCount: number; summary: string; status: string };
    };
    expect(progressBody.ok).toBe(true);
    expect(progressBody.wokeParent).toBe(false);
    expect(progressBody.delegation.stepCount).toBe(6);
    expect(progressBody.delegation.summary).not.toContain(syntheticGhToken);
    expect(progressBody.delegation.summary).toContain("[REDACTED_SECRET]");

    // 5. Completion callback triggers parent wakeup ONCE
    const completeCb = await fetch(created.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${created.callbackToken}`,
      },
      body: JSON.stringify({
        status: "completed",
        stepCount: 12,
        summary: "All tests green and PR opened",
        prUrl: "https://github.com/example/nous/pull/88",
      }),
    });
    expect(completeCb.status).toBe(200);
    const completeBody = (await completeCb.json()) as {
      ok: boolean;
      wokeParent: boolean;
      wokeSessionId: string;
      wakeupMode: string;
      delegation: { status: string; prUrl: string; wakeDispatchedAt: number | null };
    };
    expect(completeBody.ok).toBe(true);
    expect(completeBody.wokeParent).toBe(true);
    expect(completeBody.wokeSessionId).toBe(sess.id);
    expect(completeBody.wakeupMode).toBe("submitted_turn");
    expect(completeBody.delegation.wakeDispatchedAt).toBeTypeOf("number");
    expect(completeBody.delegation.prUrl).toBe("https://github.com/example/nous/pull/88");

    // Verify parent session received sanitized [EXTERNAL_DELEGATION_UPDATE] event
    const parentEvents = hub.orchestrator.listSessionEvents(sess.id, { tail: 10 });
    const wakeupEvents = parentEvents.filter(
      (e) =>
        e.kind === "child_report" &&
        typeof (e.payload as { text?: unknown }).text === "string" &&
        ((e.payload as { text: string }).text.includes("[EXTERNAL_DELEGATION_UPDATE]")),
    );
    expect(wakeupEvents).toHaveLength(1);
    expect((wakeupEvents[0]!.payload as { text: string }).text).toContain(
      "https://github.com/example/nous/pull/88",
    );

    // 6. Duplicate completion callback is strictly idempotent (never wakes parent twice)
    const dupCb = await fetch(created.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${created.callbackToken}`,
      },
      body: JSON.stringify({
        status: "completed",
        stepCount: 12,
        summary: "Duplicate delivery",
      }),
    });
    expect(dupCb.status).toBe(200);
    const dupBody = (await dupCb.json()) as { ok: boolean; wokeParent: boolean };
    expect(dupBody.ok).toBe(true);
    expect(dupBody.wokeParent).toBe(false);

    const parentEventsAfterDup = hub.orchestrator
      .listSessionEvents(sess.id, { tail: 10 })
      .filter((e) => e.kind === "child_report");
    expect(parentEventsAfterDup).toHaveLength(1);

    // 7. GET /api/v1/traces/:rootSessionId includes externalDelegations (without leaking token hash)
    const traceRes = await fetch(`${baseUrl}/api/v1/traces/${encodeURIComponent(sess.id)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(traceRes.status).toBe(200);
    const rawTrace = (await traceRes.json()) as Record<string, unknown>;
    const parsedTrace = TaskTraceResponseSchema.parse(rawTrace);
    expect(parsedTrace.externalDelegations).toHaveLength(1);
    expect(parsedTrace.externalDelegations[0]!.id).toBe(created.externalDelegationId);
    expect(parsedTrace.externalDelegations[0]!.status).toBe("completed");
    expect(JSON.stringify(rawTrace)).not.toContain(created.callbackToken);
    expect(JSON.stringify(rawTrace)).not.toContain("callbackTokenHash");
    expect(JSON.stringify(rawTrace)).not.toContain("callback_token_hash");

    // 8. Owner GET list & PATCH manual sync work cleanly
    const listRes = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(sess.id)}/external-delegations`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { externalDelegations: Array<{ id: string }> };
    expect(listJson.externalDelegations.map((d) => d.id)).toEqual([created.externalDelegationId]);

    const patchRes = await fetch(
      `${baseUrl}/api/v1/external-delegations/${encodeURIComponent(created.externalDelegationId)}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ branchName: "feat/federation-v2" }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      delegation: { branchName: string };
      wokeParent: boolean;
    };
    expect(patchJson.delegation.branchName).toBe("feat/federation-v2");
    expect(patchJson.wokeParent).toBe(false);
  });

  it("wakes the active rollover successor session when parent rolled over before callback completion", async () => {
    const { hub, baseUrl, token, bot } = await startHub();
    const gen1 = hub.orchestrator.createSession({ botId: bot.id, title: "Coordinator Gen 1" });

    // Register external delegation while Gen 1 is active
    const createRes = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(gen1.id)}/external-delegations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          targetHubLabel: "Maintainer Hub",
          targetBotName: "MaintainerBot",
          remoteSessionId: "remote_rollover_1",
          title: "Task completing after parent rollover",
          wakePolicy: "immediate",
          wakeParentOnComplete: true,
        }),
      },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      callbackUrl: string;
      callbackToken: string;
    };

    // Force Gen 1 -> Gen 2 rollover and bring Gen 2 to idle
    const t1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "b4-ro-1",
      sessionId: gen1.id,
      userPrompt: "Large turn",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: gen1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: {
        type: "usage",
        inputTokens: 240_000,
        cachedTokens: 0,
        outputTokens: 2_000,
        peakContextTokens: 242_000,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: gen1.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Gen 1 finished" },
    });

    const t2 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "b4-ro-2",
      sessionId: gen1.id,
      userPrompt: "Continue in Gen 2",
    });
    expect(t2.rolledOverFrom).toBe(gen1.id);
    const gen2Id = t2.sessionId;
    hub.orchestrator.ingestTurnEvent({
      sessionId: gen2Id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Gen 2 idle" },
    });

    expect(hub.orchestrator.getSession(gen1.id)?.status).toBe("closed");
    expect(hub.orchestrator.getSession(gen2Id)?.status).toBe("idle");

    // Remote completion callback arrives -> must wake Gen 2 (successor), NOT closed Gen 1!
    const cbRes = await fetch(created.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${created.callbackToken}`,
      },
      body: JSON.stringify({
        status: "completed",
        stepCount: 8,
        summary: "Remote fix ready for review",
      }),
    });
    expect(cbRes.status).toBe(200);
    const cbJson = (await cbRes.json()) as {
      ok: boolean;
      wokeParent: boolean;
      wokeSessionId: string;
    };
    expect(cbJson.ok).toBe(true);
    expect(cbJson.wokeParent).toBe(true);
    expect(cbJson.wokeSessionId).toBe(gen2Id);

    const gen2Events = hub.orchestrator.listSessionEvents(gen2Id, { tail: 10 });
    expect(
      gen2Events.some(
        (e) =>
          e.kind === "child_report" &&
          String((e.payload as { text?: unknown }).text ?? "").includes(
            "[EXTERNAL_DELEGATION_UPDATE]",
          ),
      ),
    ).toBe(true);
  });

  it("supports wait_all batch callbacks waking parent once with combined summary", async () => {
    const { hub, baseUrl, token, bot } = await startHub();
    const parent = hub.orchestrator.createSession({ botId: bot.id, title: "Batch Parent" });

    const createOne = async (remoteSessionId: string, title: string) => {
      const res = await fetch(
        `${baseUrl}/api/v1/sessions/${encodeURIComponent(parent.id)}/external-delegations`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            batchKey: "batch-alpha",
            wakePolicy: "wait_all",
            targetHubLabel: "Maintainer Hub",
            targetBotName: "MaintainerBot",
            remoteSessionId,
            title,
            wakeParentOnComplete: true,
          }),
        },
      );
      expect(res.status).toBe(201);
      return (await res.json()) as { callbackUrl: string; callbackToken: string };
    };

    const task1 = await createOne("remote_batch_1", "Track 1");
    const task2 = await createOne("remote_batch_2", "Track 2");

    // Task 1 finishes first -> parent must NOT wake yet
    const cb1 = await fetch(task1.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${task1.callbackToken}`,
      },
      body: JSON.stringify({ status: "completed", stepCount: 5, summary: "Track 1 done" }),
    });
    expect(cb1.status).toBe(200);
    expect(((await cb1.json()) as { wokeParent: boolean }).wokeParent).toBe(false);

    // Task 2 finishes -> parent wakes ONCE with both tracks in batch summary
    const cb2 = await fetch(task2.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${task2.callbackToken}`,
      },
      body: JSON.stringify({ status: "completed", stepCount: 7, summary: "Track 2 done" }),
    });
    expect(cb2.status).toBe(200);
    const cb2Json = (await cb2.json()) as { wokeParent: boolean; wokeSessionId: string };
    expect(cb2Json.wokeParent).toBe(true);
    expect(cb2Json.wokeSessionId).toBe(parent.id);

    const wakeups = hub.orchestrator
      .listSessionEvents(parent.id, { tail: 10 })
      .filter((e) => e.kind === "child_report");
    expect(wakeups).toHaveLength(1);
    const bodyText = String((wakeups[0]!.payload as { text?: unknown }).text ?? "");
    expect(bodyText).toContain("[EXTERNAL_DELEGATION_UPDATE]");
    expect(bodyText).toContain("batch-alpha");
    expect(bodyText).toContain("Track 1");
    expect(bodyText).toContain("Track 2");
  });

  it("exposes nous_external_delegation_track MCP tool on L1 sessions, enforces tree scope, and blocks L0 read-only sessions", async () => {
    const { hub, baseUrl, bot, readOnlyBot } = await startHub();
    const l1Sess = hub.orchestrator.createSession({ botId: bot.id, title: "L1 Coordinator" });
    const otherTreeSess = hub.orchestrator.createSession({ botId: bot.id, title: "Unrelated Tree" });
    const l0Sess = hub.orchestrator.createSession({ botId: readOnlyBot.id, title: "L0 ReadOnly" });

    // L1 tools/list includes nous_external_delegation_track
    const l1Tools = await mcpRpc(baseUrl, hub, l1Sess.id, "tools/list");
    expect(l1Tools.result?.tools?.some((t) => t.name === "nous_external_delegation_track")).toBe(
      true,
    );

    // Owner read_only session keeps constant KV-cache-safe tools/list while tools/call blocks with FORBIDDEN_BY_L0_POLICY;
    // permanently non-owner-locked guest session hides write tools from tools/list as well
    const l0Tools = await mcpRpc(baseUrl, hub, l0Sess.id, "tools/list");
    expect(l0Tools.result?.tools?.some((t) => t.name === "nous_external_delegation_track")).toBe(
      true,
    );
    const guestLockedSess = hub.orchestrator.createSession({
      botId: readOnlyBot.id,
      title: "Guest Locked L0",
      ownerLockedReadonly: true,
    });
    const guestTools = await mcpRpc(baseUrl, hub, guestLockedSess.id, "tools/list");
    expect(guestTools.result?.tools?.some((t) => t.name === "nous_external_delegation_track")).toBe(
      false,
    );

    const l0Call = await mcpRpc(baseUrl, hub, l0Sess.id, "tools/call", {
      name: "nous_external_delegation_track",
      arguments: {
        targetHubLabel: "Maintainer Hub",
        targetBotName: "MaintainerBot",
        remoteSessionId: "remote_l0_blocked",
        title: "Must be blocked",
      },
    });
    expect(l0Call.result?.isError).toBe(true);
    expect(l0Call.result?.content?.[0]?.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // L1 session registers external delegation via MCP tool
    const createCall = await mcpRpc(baseUrl, hub, l1Sess.id, "tools/call", {
      name: "nous_external_delegation_track",
      arguments: {
        targetHubLabel: "Maintainer Hub",
        targetProfile: "oss",
        targetBotName: "MaintainerBot",
        remoteSessionId: "remote_mcp_1",
        remoteHubUrl: "https://maintainer.example.com",
        title: "MCP tracked external task",
        branchName: "feat/mcp-track",
      },
    });
    expect(createCall.result?.isError).toBe(false);
    const createdPayload = JSON.parse(createCall.result!.content![0]!.text) as {
      action: string;
      externalDelegationId: string;
      callbackUrl: string;
      callbackToken: string;
    };
    expect(createdPayload.action).toBe("created");
    expect(createdPayload.externalDelegationId).toMatch(/^extdel_/);
    expect(createdPayload.callbackToken).toMatch(/^extcb_/);
    expect(createdPayload.callbackUrl).toContain("/api/v1/federation/callbacks/");

    // Unrelated tree session cannot update this external delegation
    const crossTreeUpdate = await mcpRpc(baseUrl, hub, otherTreeSess.id, "tools/call", {
      name: "nous_external_delegation_track",
      arguments: {
        externalDelegationId: createdPayload.externalDelegationId,
        stepCount: 99,
      },
    });
    expect(crossTreeUpdate.result?.isError).toBe(true);
    expect(crossTreeUpdate.result?.content?.[0]?.text).toContain("FORBIDDEN_SESSION_SCOPE");

    // Owning L1 session can update progress via MCP tool (and callbackToken is NOT returned again)
    const updateCall = await mcpRpc(baseUrl, hub, l1Sess.id, "tools/call", {
      name: "nous_external_delegation_track",
      arguments: {
        externalDelegationId: createdPayload.externalDelegationId,
        status: "running",
        stepCount: 4,
        summary: "Synced manually via MCP",
      },
    });
    expect(updateCall.result?.isError).toBe(false);
    const updatedPayload = JSON.parse(updateCall.result!.content![0]!.text) as {
      action: string;
      callbackToken?: string;
      delegation: { stepCount: number; summary: string };
    };
    expect(updatedPayload.action).toBe("updated");
    expect(updatedPayload.callbackToken).toBeUndefined();
    expect(updatedPayload.delegation.stepCount).toBe(4);
    expect(updatedPayload.delegation.summary).toBe("Synced manually via MCP");
  });

  it("broadcasts external_delegation_updated on /ws/ui and queues wakeup into pending_child_reports when parent is busy", async () => {
    const { hub, baseUrl, token, bot } = await startHub();
    const parent = hub.orchestrator.createSession({ botId: bot.id, title: "Busy Parent" });

    // Connect a UI WebSocket listener
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`;
    const receivedEvents: Array<{ scope?: string; event?: { kind?: string; payload?: Record<string, unknown> } }> = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));
    });
    cleanups.push(() => {
      ws.close();
    });
    ws.on("message", (raw) => {
      try {
        receivedEvents.push(JSON.parse(raw.toString("utf8")));
      } catch {
        // ignore non-json frames
      }
    });

    // Put parent into active running turn
    const runningTurn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "busy-turn-1",
      sessionId: parent.id,
      userPrompt: "Currently executing",
    });
    expect(hub.orchestrator.getSession(parent.id)?.status).toBe("running");

    // Register external delegation & send completion callback while parent is running
    const createRes = await fetch(
      `${baseUrl}/api/v1/sessions/${encodeURIComponent(parent.id)}/external-delegations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          targetHubLabel: "Maintainer Hub",
          targetBotName: "MaintainerBot",
          remoteSessionId: "remote_busy_1",
          title: "Complete while parent running",
          wakeParentOnComplete: true,
        }),
      },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      externalDelegationId: string;
      callbackUrl: string;
      callbackToken: string;
    };

    const cbRes = await fetch(created.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${created.callbackToken}`,
      },
      body: JSON.stringify({
        status: "completed",
        stepCount: 5,
        summary: "Finished while parent busy",
      }),
    });
    expect(cbRes.status).toBe(200);
    const cbJson = (await cbRes.json()) as {
      ok: boolean;
      wokeParent: boolean;
      wakeupMode: string;
    };
    expect(cbJson.ok).toBe(true);
    expect(cbJson.wokeParent).toBe(true);
    expect(cbJson.wakeupMode).toBe("queued_pending_report");

    // Pending report is queued on busy parent until current turn completes
    const pendingBefore = hub.orchestrator.peekPendingChildReports(parent.id);
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0]!.summaryText).toContain("[EXTERNAL_DELEGATION_UPDATE]");

    // Finishing the running turn transitions parent to idle and flushes the queued report automatically
    hub.orchestrator.ingestTurnEvent({
      sessionId: parent.id,
      runId: runningTurn.runId,
      generation: runningTurn.generation,
      event: { type: "done", finalText: "Finished busy turn" },
    });

    const parentEvents = hub.orchestrator.listSessionEvents(parent.id, { tail: 10 });
    expect(
      parentEvents.some(
        (e) =>
          e.kind === "child_report" &&
          String((e.payload as { text?: unknown }).text ?? "").includes(
            "[EXTERNAL_DELEGATION_UPDATE]",
          ),
      ),
    ).toBe(true);

    // Wait briefly for WS frames to arrive and confirm external_delegation_updated broadcast
    await new Promise((r) => setTimeout(r, 80));
    const extEvents = receivedEvents.filter(
      (msg) => msg.scope === "durable" && msg.event?.kind === "external_delegation_updated",
    );
    expect(extEvents.length).toBeGreaterThanOrEqual(2);
    const createdEvt = extEvents.find((e) => e.event?.payload?.action === "created");
    const callbackEvt = extEvents.find((e) => e.event?.payload?.action === "callback");
    expect(createdEvt).toBeDefined();
    expect(callbackEvt).toBeDefined();
    expect(createdEvt?.event?.payload?.parentActiveDelegationsCount).toBe(1);
    expect(createdEvt?.event?.payload?.parentActiveDelegationTargets).toEqual(["MaintainerBot"]);
    expect(callbackEvt?.event?.payload?.parentActiveDelegationsCount).toBe(0);
  });

  it("classifies non-public LAN/CGNAT/ULA/.local/single-label callback URLs as unreachable across relay while allowing public FQDNs and IPs", () => {
    const unreachableUrls = [
      "http://127.0.0.1:8791/api/v1/federation/callbacks/extdel_1",
      "http://127.0.1.1:8791/api/v1/federation/callbacks/extdel_1",
      "http://localhost:8791/api/v1/federation/callbacks/extdel_1",
      "http://sub.localhost:8791/api/v1/federation/callbacks/extdel_1",
      "http://[::1]:8791/api/v1/federation/callbacks/extdel_1",
      "http://[::]:8791/api/v1/federation/callbacks/extdel_1",
      "http://0.0.0.0:8791/api/v1/federation/callbacks/extdel_1",
      "http://10.0.0.5:8791/api/v1/federation/callbacks/extdel_1",
      "http://172.16.0.1:8791/api/v1/federation/callbacks/extdel_1",
      "http://172.31.255.254:8791/api/v1/federation/callbacks/extdel_1",
      "http://192.168.1.50:8791/api/v1/federation/callbacks/extdel_1",
      "http://100.64.0.12:8791/api/v1/federation/callbacks/extdel_1",
      "http://100.127.255.254:8791/api/v1/federation/callbacks/extdel_1",
      "http://169.254.169.254:8791/api/v1/federation/callbacks/extdel_1",
      "http://[fc00::1]:8791/api/v1/federation/callbacks/extdel_1",
      "http://[fd12:3456:789a::1]:8791/api/v1/federation/callbacks/extdel_1",
      "http://[fe80::1]:8791/api/v1/federation/callbacks/extdel_1",
      "http://[::ffff:192.168.1.10]:8791/api/v1/federation/callbacks/extdel_1",
      "http://[::ffff:10.0.0.5]:8791/api/v1/federation/callbacks/extdel_1",
      "http://[::ffff:100.64.0.1]:8791/api/v1/federation/callbacks/extdel_1",
      "http://[::ffff:127.0.0.1]:8791/api/v1/federation/callbacks/extdel_1",
      "http://mac-studio.local:8791/api/v1/federation/callbacks/extdel_1",
      "http://mac-studio.local.:8791/api/v1/federation/callbacks/extdel_1",
      "http://hub.internal:8791/api/v1/federation/callbacks/extdel_1",
      "http://intranet-hub:8791/api/v1/federation/callbacks/extdel_1",
      "ws://hub.example.com/api/v1/federation/callbacks/extdel_1",
      "not-a-valid-url",
    ];
    for (const url of unreachableUrls) {
      expect(isCallbackUrlUnreachableAcrossRelay(url), `expected unreachable: ${url}`).toBe(true);
    }

    const reachableUrls = [
      "https://hub.example.com/api/v1/federation/callbacks/extdel_1",
      "http://api.nous.dev:8791/api/v1/federation/callbacks/extdel_1",
      "https://203.0.113.10:8791/api/v1/federation/callbacks/extdel_1",
      "https://172.15.255.255:8791/api/v1/federation/callbacks/extdel_1",
      "https://172.32.0.1:8791/api/v1/federation/callbacks/extdel_1",
      "https://100.63.255.255:8791/api/v1/federation/callbacks/extdel_1",
      "https://100.128.0.1:8791/api/v1/federation/callbacks/extdel_1",
      "https://[2606:4700::1111]:8791/api/v1/federation/callbacks/extdel_1",
      "https://[::ffff:203.0.113.10]:8791/api/v1/federation/callbacks/extdel_1",
    ];
    for (const url of reachableUrls) {
      expect(isCallbackUrlUnreachableAcrossRelay(url), `expected reachable: ${url}`).toBe(false);
    }
  });

  it("omits completionCallback for relay peers with non-public callback URLs, sends it for relay peers with public HTTPS FQDN, and always sends it for direct LAN peers", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const remoteDir = makeTempDir("nous-fed-cb-remote");
    const callerDir = makeTempDir("nous-fed-cb-caller");
    const remoteKeysDir = join(remoteDir, "keys");
    const callerKeysDir = join(callerDir, "keys");
    mkdirSync(remoteKeysDir, { recursive: true });
    mkdirSync(callerKeysDir, { recursive: true });

    const remoteHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "remote-cb-test-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      keysDir: remoteKeysDir,
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        reconnectIntervalMs: 200,
      },
      outboxPollMs: 60_000,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => remoteHub.stop());
    const remoteInfo = await remoteHub.start();

    // Wait for remoteHub relay registration
    const waitDeadline = Date.now() + 8_000;
    while (remoteHub.cloudPort.getStatus().state !== "connected") {
      if (Date.now() > waitDeadline) throw new Error("Timed out waiting for remoteHub relay");
      await new Promise((r) => setTimeout(r, 25));
    }
    const remotePubKey = remoteHub.cloudPort.getStatus().hubPublicKeyPem!;

    remoteHub.orchestrator.upsertNode({
      id: "node-remote-cb",
      name: "Remote Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-remote-cb",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [remoteDir],
      status: "online",
    });
    remoteHub.orchestrator.createBot({
      name: "RemoteWorkerA",
      defaultNodeId: "node-remote-cb",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: remoteDir,
      tokenBudgetPerRoot: 0,
    });
    remoteHub.orchestrator.createBot({
      name: "RemoteWorkerB",
      defaultNodeId: "node-remote-cb",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: remoteDir,
      tokenBudgetPerRoot: 0,
    });

    // Direct non-relay mock HTTP peer to capture exact request bodies
    const directReceivedRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const directMockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        const urlPath = req.url ?? "";
        directReceivedRequests.push({ path: urlPath, body: parsedBody });
        res.setHeader("content-type", "application/json");
        if (req.method === "GET" && urlPath === "/api/v1/bots") {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              bots: [
                { id: "bot_direct_a", name: "DirectWorkerA", homeDir: remoteDir },
                { id: "bot_direct_b", name: "DirectWorkerB", homeDir: remoteDir },
              ],
            }),
          );
          return;
        }
        if (req.method === "POST" && urlPath === "/api/v1/sessions") {
          res.statusCode = 201;
          res.end(JSON.stringify({ session: { id: `sess_direct_${directReceivedRequests.length}` } }));
          return;
        }
        if (req.method === "POST" && urlPath.includes("/turns")) {
          res.statusCode = 200;
          res.end(JSON.stringify({ sessionId: "sess_direct_1", runId: "run_direct_1" }));
          return;
        }
        if (req.method === "POST" && urlPath === "/api/v1/races") {
          res.statusCode = 201;
          res.end(
            JSON.stringify({
              raceId: "race_direct_1",
              created: [
                { sessionId: "sess_direct_race_1", runId: "run_race_1" },
                { sessionId: "sess_direct_race_2", runId: "run_race_2" },
              ],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "NOT_FOUND" }));
      });
    });
    await new Promise<void>((resolve) => directMockServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(
      () => new Promise<void>((resolve) => directMockServer.close(() => resolve())),
    );
    const directAddr = directMockServer.address();
    if (!directAddr || typeof directAddr === "string") {
      throw new Error("Expected TCP address for directMockServer");
    }
    const directPeerUrl = `http://127.0.0.1:${directAddr.port}`;

    // Caller Hub bound on 0.0.0.0 so Host / X-Forwarded-Proto headers determine callbackUrl per request
    const callerToken = "caller-cb-test-token";
    const callerHub = new HubServer({
      host: "0.0.0.0",
      port: 0,
      dbPath: ":memory:",
      apiToken: callerToken,
      profileName: "home",
      networkBoundary: "lan_with_relay",
      keysDir: callerKeysDir,
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
        reconnectIntervalMs: 200,
      },
      federationRelayPollIntervalMs: 0,
      federationPeers: [
        {
          id: "relay-peer",
          label: "Relay Peer",
          relay: {
            relayUrl: relayInfo.url,
            hubPublicKeyPem: remotePubKey,
            allowLocalInsecureWs: true,
          },
          allowedBots: ["RemoteWorkerA", "RemoteWorkerB"],
        },
        {
          id: "direct-lan-peer",
          label: "Direct LAN Peer",
          hubUrl: directPeerUrl,
          resolvedToken: "direct-peer-token",
          allowedBots: ["DirectWorkerA", "DirectWorkerB"],
        },
      ],
      outboxPollMs: 60_000,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    cleanups.push(() => callerHub.stop());
    await callerHub.start();

    const callerDeadline = Date.now() + 8_000;
    while (callerHub.cloudPort.getStatus().state !== "connected") {
      if (Date.now() > callerDeadline) throw new Error("Timed out waiting for callerHub relay");
      await new Promise((r) => setTimeout(r, 25));
    }
    const callerPubKey = callerHub.cloudPort.getStatus().hubPublicKeyPem!;

    // Pair caller Hub on remote Hub
    const pairRes = await fetch(`${remoteInfo.baseUrl}/api/v1/relay/peers`, {
      method: "POST",
      headers: {
        authorization: "Bearer remote-cb-test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        peerId: "caller-cb-test",
        label: "Caller CB Test Hub",
        publicKeyPem: callerPubKey,
      }),
    });
    expect(pairRes.status).toBe(201);

    callerHub.orchestrator.upsertNode({
      id: "node-caller-cb",
      name: "Caller Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-caller-cb",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    const callerBot = callerHub.orchestrator.createBot({
      name: "CallerCoord",
      defaultNodeId: "node-caller-cb",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: callerDir,
      tokenBudgetPerRoot: 0,
    });
    const parentSess = callerHub.orchestrator.createSession({
      botId: callerBot.id,
      title: "Callback Routing Test",
    });

    async function dispatchViaApp(
      host: string,
      proto: "http" | "https",
      payload: Record<string, unknown>,
    ): Promise<{ remoteSessionId: string; remoteRaceId?: string; callbackUrl: string }> {
      const req = new Request(
        `http://localhost/api/v1/sessions/${encodeURIComponent(parentSess.id)}/federation/delegate`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${callerToken}`,
            "content-type": "application/json",
            host,
            "x-forwarded-proto": proto,
          },
          body: JSON.stringify(payload),
        },
      );
      const res = await callerHub.app.fetch(req);
      expect(res.status).toBe(201);
      return (await res.json()) as {
        remoteSessionId: string;
        remoteRaceId?: string;
        callbackUrl: string;
      };
    }

    // Observe every decrypted HTTP request dispatched into remoteHub via the E2EE Blind Relay
    const relayReceivedRequests: Array<{
      method: string;
      path: string;
      body: Record<string, unknown>;
    }> = [];
    const origRemoteFetch = remoteHub.app.fetch.bind(remoteHub.app);
    remoteHub.app.fetch = async (request: Request, ...rest: unknown[]) => {
      const parsedUrl = new URL(request.url);
      if (request.method === "POST") {
        try {
          const text = await request.clone().text();
          relayReceivedRequests.push({
            method: request.method,
            path: parsedUrl.pathname,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        } catch {
          // ignore non-json bodies
        }
      }
      return (origRemoteFetch as (...args: unknown[]) => Response | Promise<Response>)(
        request,
        ...rest,
      );
    };

    const listRemoteCallbacks = (sessionId: string): Array<{ callback_url: string }> =>
      remoteHub.coreDb.db
        .prepare("SELECT callback_url FROM session_completion_callbacks WHERE session_id = ?")
        .all(sessionId) as Array<{ callback_url: string }>;

    // 1. Relay peer + non-public callback URLs (RFC1918 LAN, CGNAT, IPv6 ULA, .local) -> completionCallback OMITTED
    const nonPublicHosts = [
      "192.168.1.50:8791",
      "100.64.0.12:8791",
      "[fd12:3456::1]:8791",
      "mac-studio.local:8791",
    ];
    for (const host of nonPublicHosts) {
      relayReceivedRequests.length = 0;
      const single = await dispatchViaApp(host, "http", {
        peerId: "relay-peer",
        targetBot: "RemoteWorkerA",
        prompt: `Single turn test from ${host}`,
        title: `Non-public single (${host})`,
      });
      expect(single.callbackUrl).toContain(host);
      const relayTurnReq = relayReceivedRequests.find((r) => r.path.includes("/turns"));
      expect(relayTurnReq, `relay turn request for ${host}`).toBeDefined();
      expect(relayTurnReq?.body.completionCallback, `single turn callback for ${host}`).toBeUndefined();
      expect(listRemoteCallbacks(single.remoteSessionId), `single DB callback for ${host}`).toHaveLength(
        0,
      );

      relayReceivedRequests.length = 0;
      const race = await dispatchViaApp(host, "http", {
        peerId: "relay-peer",
        prompt: `Race test from ${host}`,
        title: `Non-public race (${host})`,
        race: {
          targets: [{ botId: "RemoteWorkerA" }, { botId: "RemoteWorkerB" }],
          isolationMode: "shared_readonly",
        },
      });
      expect(race.remoteRaceId).toBeTruthy();
      const relayRaceReq = relayReceivedRequests.find((r) => r.path === "/api/v1/races");
      expect(relayRaceReq, `relay race request for ${host}`).toBeDefined();
      expect(relayRaceReq?.body.completionCallback, `race callback for ${host}`).toBeUndefined();
    }

    // 2. Relay peer + public HTTPS FQDN callbackUrl -> completionCallback IS sent for both single-turn & race
    relayReceivedRequests.length = 0;
    const publicSingle = await dispatchViaApp("hub.example.com", "https", {
      peerId: "relay-peer",
      targetBot: "RemoteWorkerA",
      prompt: "Public single turn test",
      title: "Public relay single",
    });
    expect(publicSingle.callbackUrl).toMatch(/^https:\/\/hub\.example\.com\/api\/v1\/federation\/callbacks\//);
    const publicTurnReq = relayReceivedRequests.find((r) => r.path.includes("/turns"));
    expect(publicTurnReq?.body.completionCallback).toMatchObject({
      url: publicSingle.callbackUrl,
    });
    const publicSingleCbs = listRemoteCallbacks(publicSingle.remoteSessionId);
    expect(publicSingleCbs).toHaveLength(1);
    expect(publicSingleCbs[0]!.callback_url).toBe(publicSingle.callbackUrl);

    relayReceivedRequests.length = 0;
    const publicRace = await dispatchViaApp("hub.example.com", "https", {
      peerId: "relay-peer",
      prompt: "Public race test",
      title: "Public relay race",
      race: {
        targets: [{ botId: "RemoteWorkerA" }, { botId: "RemoteWorkerB" }],
        isolationMode: "shared_readonly",
      },
    });
    expect(publicRace.remoteRaceId).toBeTruthy();
    const publicRaceReq = relayReceivedRequests.find((r) => r.path === "/api/v1/races");
    expect(publicRaceReq?.body.completionCallback).toMatchObject({
      url: publicRace.callbackUrl,
    });

    // 3. Direct non-relay peer + private LAN IPv4 callbackUrl -> completionCallback IS still sent!
    directReceivedRequests.length = 0;
    const directSingle = await dispatchViaApp("192.168.1.50:8791", "http", {
      peerId: "direct-lan-peer",
      targetBot: "DirectWorkerA",
      prompt: "Direct LAN single turn",
      title: "Direct LAN single",
    });
    const directTurnReq = directReceivedRequests.find((r) => r.path.includes("/turns"));
    expect(directTurnReq).toBeDefined();
    expect(directTurnReq?.body.completionCallback).toMatchObject({
      url: directSingle.callbackUrl,
    });
    expect(directSingle.callbackUrl).toMatch(/^http:\/\/192\.168\.1\.50:8791\/api\/v1\/federation\/callbacks\//);

    directReceivedRequests.length = 0;
    const directRace = await dispatchViaApp("192.168.1.50:8791", "http", {
      peerId: "direct-lan-peer",
      prompt: "Direct LAN race",
      title: "Direct LAN race",
      race: {
        targets: [{ botId: "DirectWorkerA" }, { botId: "DirectWorkerB" }],
        isolationMode: "shared_readonly",
      },
    });
    const directRaceReq = directReceivedRequests.find((r) => r.path === "/api/v1/races");
    expect(directRaceReq).toBeDefined();
    expect(directRaceReq?.body.completionCallback).toMatchObject({
      url: directRace.callbackUrl,
    });
  });

  it("isolates GET /api/v1/sessions/:id/external-delegations?scope=subtree and WS delegationAncestorSessionIds across fork and sidechat boundaries", async () => {
    const { hub, baseUrl, token, bot } = await startHub();
    const root = hub.orchestrator.createSession({ botId: bot.id, title: "Original Root" });
    const forkB = hub.orchestrator.forkSession({
      sourceSessionId: root.id,
      atTurn: 0,
      title: "Forked Branch B",
    }).session;
    const sidechatS = hub.orchestrator.createSidechatSession({
      parentSessionId: root.id,
      firstQuestion: "Check deployment logs",
    });
    const childC = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: forkB.id,
      title: "Child C under Fork B",
    });
    const childD = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: root.id,
      title: "Child D under Root",
    });

    // Attach WS listener BEFORE awaiting open to avoid immediate-frame race
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`;
    const receivedEvents: Array<{
      scope?: string;
      event?: { kind?: string; payload?: Record<string, unknown> };
    }> = [];
    const ws = new WebSocket(wsUrl);
    ws.on("message", (raw) => {
      try {
        receivedEvents.push(JSON.parse(raw.toString("utf8")));
      } catch {
        // ignore non-json frames
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));
    });
    cleanups.push(() => {
      ws.close();
    });

    const registerExt = async (parentSessionId: string, remoteSessionId: string, title: string) => {
      const res = await fetch(
        `${baseUrl}/api/v1/sessions/${encodeURIComponent(parentSessionId)}/external-delegations`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            targetHubLabel: "Peer Hub",
            targetBotName: "RemoteWorker",
            remoteSessionId,
            title,
          }),
        },
      );
      expect(res.status).toBe(201);
      return (await res.json()) as { externalDelegationId: string };
    };

    const extB = await registerExt(forkB.id, "rem_b", "Fork B task");
    const extS = await registerExt(sidechatS.id, "rem_s", "SideChat S task");
    const extC = await registerExt(childC.id, "rem_c", "Child C task");
    const extD = await registerExt(childD.id, "rem_d", "Child D task");

    const fetchScoped = async (sessionId: string, scope?: string) => {
      const qs = scope ? `?scope=${encodeURIComponent(scope)}` : "";
      const res = await fetch(
        `${baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/external-delegations${qs}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { externalDelegations: Array<{ id: string }> };
      return body.externalDelegations.map((d) => d.id);
    };

    // scope=subtree strictly excludes fork & sidechat branches while including genuine delegation descendants
    expect(await fetchScoped(root.id, "subtree")).toEqual([extD.externalDelegationId]);
    expect(await fetchScoped(forkB.id, "subtree")).toEqual([
      extB.externalDelegationId,
      extC.externalDelegationId,
    ]);
    expect(await fetchScoped(sidechatS.id, "subtree")).toEqual([extS.externalDelegationId]);
    expect(await fetchScoped(childC.id, "subtree")).toEqual([extC.externalDelegationId]);

    // default scope=session returns only the session's own lane
    expect(await fetchScoped(root.id)).toEqual([]);
    expect(await fetchScoped(forkB.id)).toEqual([extB.externalDelegationId]);

    // explicit scope=root remains backward-compatible
    expect(await fetchScoped(root.id, "root")).toEqual([
      extB.externalDelegationId,
      extS.externalDelegationId,
      extC.externalDelegationId,
      extD.externalDelegationId,
    ]);

    // Verify WS broadcasts carry strictly scoped delegationAncestorSessionIds
    await new Promise((r) => setTimeout(r, 80));
    const extEvents = receivedEvents.filter(
      (m) => m.scope === "durable" && m.event?.kind === "external_delegation_updated",
    );
    const findAncestors = (extId: string) =>
      extEvents.find((m) => m.event?.payload?.externalDelegationId === extId)?.event?.payload
        ?.delegationAncestorSessionIds as string[] | undefined;

    expect(findAncestors(extB.externalDelegationId)).toEqual([forkB.id]);
    expect(findAncestors(extS.externalDelegationId)).toEqual([sidechatS.id]);
    expect(findAncestors(extC.externalDelegationId)).toEqual([childC.id, forkB.id]);
    expect(findAncestors(extD.externalDelegationId)).toEqual([childD.id, root.id]);
  });
});
