import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { TaskTraceResponseSchema } from "@nous/protocol";
import { HubServer } from "./hub-server.js";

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
});
