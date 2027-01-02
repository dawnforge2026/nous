import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_PENDING_WAKEUPS_PER_SESSION } from "@nous/core-engine";
import {
  MCP_TOOL_GROUPS,
  type DesktopCuaCapabilities,
  type NodeCapabilities,
} from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

const SAMPLE_DESKTOP_CUA_CAPS: DesktopCuaCapabilities = {
  available: true,
  provider: "macos-ax",
  backgroundInput: true,
  helperVersion: "0.7.5",
  sessionState: "active",
};

describe("v0.8.0 Wave 1: One-shot wakeups, Decision Cards (nous_ask_decision) & Cache-Safe MCP toolGroups pruning", () => {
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

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function startHub(): Promise<{
    hub: HubServer;
    baseUrl: string;
    wsNodeUrl: string;
    dir: string;
    token: string;
  }> {
    const dir = makeTempDir("nous-v080-wave1");
    const token = "wave1-test-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 20,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      approvalTimeoutMs: 5_000,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());
    return {
      hub,
      baseUrl: started.baseUrl,
      wsNodeUrl: started.wsNodeUrl,
      dir,
      token,
    };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    capabilities?: Partial<NodeCapabilities>;
  }): Promise<{ ws: WebSocket; calls: Array<{ method: string; params: Record<string, unknown> }> }> {
    const keyPair = generateEd25519KeyPair();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)), 5_000);
      ws.on("message", (raw) => {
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
                  ...(opts.capabilities ?? {}),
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
          calls.push({ method: msg.method, params: msg.params ?? {} });
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      ws.on("error", reject);
    });

    return { ws, calls };
  }

  async function mcpRequest(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<{ rawText: string; json: Record<string, unknown> }> {
    const mcpToken = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        ...(params ? { params } : {}),
      }),
    });
    const rawText = await res.text();
    return { rawText, json: JSON.parse(rawText) as Record<string, unknown> };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: Record<string, unknown> }> {
    const { json } = await mcpRequest(baseUrl, hub, sessionId, "tools/call", {
      name,
      arguments: args,
    });
    const result = json.result as { isError?: boolean; content?: Array<{ text?: string }> };
    const text = result?.content?.[0]?.text ?? "";
    let data: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // plain error text
    }
    return { isError: Boolean(result?.isError), text, data };
  }

  // ==================== PART 1: One-Shot Delayed Wakeups ====================

  it("Part 1: schedules one-shot wakeups, enforces cap & L0 block, lists/cancels, and fires strictly once into target session or bot fallback", async () => {
    const { hub, baseUrl, wsNodeUrl, dir, token } = await startHub();
    await connectMockNode({ wsUrl: wsNodeUrl, nodeId: "node-w1", allowedRoots: [dir] });

    const botA = hub.orchestrator.createBot({
      name: "wakeup-bot-a",
      defaultNodeId: "node-w1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const botB = hub.orchestrator.createBot({
      name: "wakeup-bot-b",
      defaultNodeId: "node-w1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L0",
    });

    const sessA = hub.orchestrator.createSession({ botId: botA.id, title: "CI Watcher" });
    const sessB = hub.orchestrator.createSession({ botId: botB.id, title: "Readonly Session" });

    // 1. L0 session is hard-blocked from nous_schedule_wakeup & nous_schedule_cancel, but allowed nous_schedule_list
    const l0Sched = await callMcpTool(baseUrl, hub, sessB.id, "nous_schedule_wakeup", {
      delaySeconds: 60,
      prompt: "Should fail",
    });
    expect(l0Sched.isError).toBe(true);
    expect(l0Sched.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const l0List = await callMcpTool(baseUrl, hub, sessB.id, "nous_schedule_list", {});
    expect(l0List.isError).toBe(false);
    expect(l0List.data?.wakeups).toEqual([]);

    // 2. Validation: mutually exclusive delaySeconds vs runAt
    const badBoth = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_wakeup", {
      delaySeconds: 60,
      runAt: new Date(Date.now() + 120_000).toISOString(),
      prompt: "Both set",
    });
    expect(badBoth.isError).toBe(true);

    const badTooShort = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_wakeup", {
      delaySeconds: 5,
      prompt: "Too short",
    });
    expect(badTooShort.isError).toBe(true);

    // 3. Valid schedule via delaySeconds (explicit autoDelete: false for audit retention assertion)
    const sched1 = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_wakeup", {
      delaySeconds: 60,
      title: "Check CI run",
      prompt: "Check CI pipeline status and summarize failures.",
      autoDelete: false,
    });
    expect(sched1.isError).toBe(false);
    expect(sched1.data?.ok).toBe(true);
    expect(sched1.data?.mode).toBe("once");
    expect(sched1.data?.targetSessionId).toBe(sessA.id);
    const wakeupId1 = String(sched1.data?.wakeupId);
    const runAtMs1 = Number(sched1.data?.runAtMs);

    // 4. Valid schedule via ISO runAt + cancel flow
    const sched2 = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_wakeup", {
      runAt: new Date(Date.now() + 180_000).toISOString(),
      title: "Cancel me",
      prompt: "Should never fire",
    });
    expect(sched2.isError).toBe(false);
    const wakeupId2 = String(sched2.data?.wakeupId);

    const listedBeforeCancel = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_list", {});
    expect((listedBeforeCancel.data?.wakeups as Array<unknown>).length).toBe(2);

    const cancelled = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_cancel", {
      wakeupId: wakeupId2,
    });
    expect(cancelled.isError).toBe(false);
    expect(cancelled.data?.cancelled).toBe(true);

    const listedAfterCancel = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_list", {});
    expect((listedAfterCancel.data?.wakeups as Array<{ wakeupId: string }>).map((w) => w.wakeupId)).toEqual([
      wakeupId1,
    ]);

    // 5. Before runAt: tick must NOT fire
    expect(await hub.cron.tick(new Date(runAtMs1 - 5_000))).toEqual([]);

    // 6. Concurrent ticks at/after runAt must fire EXACTLY ONCE into the SAME session
    const [tickA, tickB] = await Promise.all([
      hub.cron.tick(new Date(runAtMs1 + 1_000)),
      hub.cron.tick(new Date(runAtMs1 + 1_000)),
    ]);
    expect([...tickA, ...tickB]).toEqual([wakeupId1]);

    // Subsequent tick must NOT double-fire
    expect(await hub.cron.tick(new Date(runAtMs1 + 60_000))).toEqual([]);

    // Verify turn appended into the SAME session with [SCHEDULED_WAKEUP ...] metadata prefix
    const eventsA = hub.orchestrator.listSessionEvents(sessA.id, 20);
    const userMsgs = eventsA.filter((e) => e.kind === "user_msg");
    expect(userMsgs).toHaveLength(1);
    const msgText = String((userMsgs[0]!.payload as { text?: string }).text ?? "");
    expect(msgText).toContain(`[SCHEDULED_WAKEUP id=${wakeupId1}`);
    expect(msgText).toContain("Check CI pipeline status and summarize failures.");

    // Verify wakeup retained for audit with enabled=false & firedAt set, hidden from default active list
    const storedJob = hub.orchestrator.getCronJob(wakeupId1);
    expect(storedJob?.enabled).toBe(false);
    expect(typeof storedJob?.firedAt).toBe("number");
    const activeAfterFire = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_list", {});
    expect(activeAfterFire.data?.wakeups).toEqual([]);
    const allAfterFire = await callMcpTool(baseUrl, hub, sessA.id, "nous_schedule_list", {
      includeCompleted: true,
    });
    expect((allAfterFire.data?.wakeups as Array<unknown>).length).toBeGreaterThanOrEqual(2);

    // 7. Fallback to new session for botId when target session is closed (via REST POST /api/v1/cron mode=once)
    const restOnceRes = await fetch(`${baseUrl}/api/v1/cron`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        name: "Bot fallback wakeup",
        mode: "once",
        runAt: new Date(Date.now() + 30_000).toISOString(),
        botId: botA.id,
        prompt: "Run detached health check",
        autoDelete: true,
      }),
    });
    expect(restOnceRes.status).toBe(201);
    const restOnceBody = (await restOnceRes.json()) as { job: { id: string; runAt: number; scheduleMode: string } };
    expect(restOnceBody.job.scheduleMode).toBe("once");

    const sessionsBefore = hub.orchestrator.listSessions({ botId: botA.id }).length;
    const firedFallback = await hub.cron.tick(new Date(restOnceBody.job.runAt + 1_000));
    expect(firedFallback).toEqual([restOnceBody.job.id]);
    // autoDelete: true deletes row on fire
    expect(hub.orchestrator.getCronJob(restOnceBody.job.id)).toBeNull();
    expect(hub.orchestrator.listSessions({ botId: botA.id }).length).toBe(sessionsBefore + 1);

    // 8. Guardrail cap: 20 pending wakeups per session allowed, 21st rejected
    const sessCap = hub.orchestrator.createSession({ botId: botA.id, title: "Cap Test" });
    for (let i = 0; i < MAX_PENDING_WAKEUPS_PER_SESSION; i++) {
      const r = await callMcpTool(baseUrl, hub, sessCap.id, "nous_schedule_wakeup", {
        delaySeconds: 120 + i,
        prompt: `Pending wakeup #${i}`,
      });
      expect(r.isError).toBe(false);
    }
    const overCap = await callMcpTool(baseUrl, hub, sessCap.id, "nous_schedule_wakeup", {
      delaySeconds: 999,
      prompt: "Over limit",
    });
    expect(overCap.isError).toBe(true);
    expect(overCap.text).toContain("WAKEUP_LIMIT_EXCEEDED");
  });

  // ==================== PART 2: Freeform Decision Cards (nous_ask_decision) ====================

  it("Part 2: nous_ask_decision returns async_handoff, populates Needs You Inbox, auto-resumes on answer, does not resume on dismiss, and cleans up on rollback/delete", async () => {
    const { hub, baseUrl, wsNodeUrl, dir, token } = await startHub();
    await connectMockNode({ wsUrl: wsNodeUrl, nodeId: "node-dec", allowedRoots: [dir] });

    const botL1 = hub.orchestrator.createBot({
      name: "planner-bot",
      defaultNodeId: "node-dec",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const botL0 = hub.orchestrator.createBot({
      name: "readonly-bot",
      defaultNodeId: "node-dec",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L0",
    });

    const sess = hub.orchestrator.createSession({ botId: botL1.id, title: "Deploy Strategy" });
    const sessL0 = hub.orchestrator.createSession({ botId: botL0.id, title: "Readonly" });

    // 1. L0 hard-blocked
    const l0Res = await callMcpTool(baseUrl, hub, sessL0.id, "nous_ask_decision", {
      title: "Blocked",
      question: "Should fail?",
      options: [{ label: "A" }, { label: "B" }],
    });
    expect(l0Res.isError).toBe(true);
    expect(l0Res.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // 2. Start turn 1 and invoke nous_ask_decision -> async_handoff receipt
    const turn1 = hub.orchestrator.submitTurn({
      callerId: "web",
      requestId: "dec-turn-1",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "Plan production deployment",
    });

    const syntheticSecret = ["ghp", "1234567890abcdefghij"].join("_");
    const askRes = await callMcpTool(baseUrl, hub, sess.id, "nous_ask_decision", {
      title: "Choose Deployment Strategy",
      contextMd: `Staging passed all checks. Key ${syntheticSecret} should be redacted.`,
      question: "Which rollout strategy should we use for v0.8.0?",
      options: [
        { id: "canary", label: "Canary 10%", description: "Lowest blast radius", recommended: true },
        { id: "blue_green", label: "Blue/Green", description: "Instant switchback" },
      ],
      multiSelect: false,
      allowCustomText: true,
    });
    expect(askRes.isError).toBe(false);
    expect(askRes.data?.ok).toBe(true);
    expect(askRes.data?.mode).toBe("async_handoff");
    expect(askRes.data?.status).toBe("pending");
    expect(String(askRes.data?.instruction)).toContain("automatically resume");
    const decisionId = String(askRes.data?.decisionId);

    // Finish turn 1 -> session transitions cleanly into `paused` awaiting owner decision
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: turn1.runId,
      generation: turn1.generation,
      event: { type: "done", finalText: "Waiting for your rollout decision." },
    });
    expect(hub.orchestrator.getSession(sess.id)?.status).toBe("paused");

    // 3. Verify Inbox (/api/v1/inbox, /api/v1/needs-you, /api/v1/bootstrap) includes pendingDecisions in totalCount + redacts secrets
    for (const path of ["/api/v1/inbox", "/api/v1/needs-you"]) {
      const inboxRes = await fetch(`${baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(inboxRes.status).toBe(200);
      const inbox = (await inboxRes.json()) as {
        pendingDecisions: Array<{ id: string; contextMd: string; botName: string }>;
        totalCount: number;
      };
      expect(inbox.pendingDecisions).toHaveLength(1);
      expect(inbox.pendingDecisions[0]?.id).toBe(decisionId);
      expect(inbox.pendingDecisions[0]?.botName).toBe("planner-bot");
      expect(inbox.pendingDecisions[0]?.contextMd).toContain("[REDACTED_SECRET]");
      expect(inbox.pendingDecisions[0]?.contextMd).not.toContain(syntheticSecret);
      expect(inbox.totalCount).toBe(1);
    }

    // 4. Validation on answer: empty answer and multi-option on single-select rejected with 400
    const emptyAns = await fetch(`${baseUrl}/api/v1/decisions/${decisionId}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    expect(emptyAns.status).toBe(400);

    const multiOnSingle = await fetch(`${baseUrl}/api/v1/decisions/${decisionId}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ selectedOptionIds: ["canary", "blue_green"] }),
    });
    expect(multiOnSingle.status).toBe(400);

    // 5. Valid answer -> atomically resolves, emits decision_answered, removes from inbox, AND auto-resumes session!
    const ansRes = await fetch(`${baseUrl}/api/v1/decisions/${decisionId}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        selectedOptionIds: ["canary"],
        customText: "Monitor p99 latency for 15 minutes",
        answeredBy: "owner-test",
      }),
    });
    expect(ansRes.status).toBe(200);
    const ansBody = (await ansRes.json()) as {
      ok: boolean;
      resumed: boolean;
      decision: { status: string; selectedOptionIds: string[]; customText: string };
    };
    expect(ansBody.ok).toBe(true);
    expect(ansBody.resumed).toBe(true);
    expect(ansBody.decision.status).toBe("answered");
    expect(ansBody.decision.selectedOptionIds).toEqual(["canary"]);

    // Duplicate answer fails atomically with 409
    const dupAns = await fetch(`${baseUrl}/api/v1/decisions/${decisionId}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ selectedOptionIds: ["blue_green"] }),
    });
    expect(dupAns.status).toBe(409);

    // Verify durable events include decision_requested, decision_answered, AND a new user_msg resume turn!
    const evtsAfterAns = hub.orchestrator.listSessionEvents(sess.id, 50);
    expect(evtsAfterAns.some((e) => e.kind === "decision_requested")).toBe(true);
    expect(evtsAfterAns.some((e) => e.kind === "decision_answered")).toBe(true);
    const resumeTurnEvt = evtsAfterAns.filter((e) => e.kind === "user_msg").at(-1);
    const resumeText = String((resumeTurnEvt?.payload as { text?: string })?.text ?? "");
    expect(resumeText).toContain(`[DECISION_ANSWERED decisionId=${decisionId}]`);
    expect(resumeText).toContain("Canary 10% (canary)");
    expect(resumeText).toContain("Monitor p99 latency for 15 minutes");
    expect(hub.orchestrator.getSession(sess.id)?.turnCount).toBe(2);

    // 6. Dismiss flow: marks dismissed and does NOT dispatch a resume turn
    const sess2 = hub.orchestrator.createSession({ botId: botL1.id, title: "Dismiss Test" });
    const ask2 = await callMcpTool(baseUrl, hub, sess2.id, "nous_ask_decision", {
      title: "Optional Cleanup",
      question: "Clean old logs?",
      options: [{ label: "Yes" }, { label: "No" }],
    });
    const decId2 = String(ask2.data?.decisionId);
    const turnsBeforeDismiss = hub.orchestrator.getSession(sess2.id)!.turnCount;

    const dismissRes = await fetch(`${baseUrl}/api/v1/decisions/${decId2}/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reason: "Not needed" }),
    });
    expect(dismissRes.status).toBe(200);
    const dismissBody = (await dismissRes.json()) as {
      ok: boolean;
      resumed: boolean;
      decision: { status: string };
    };
    expect(dismissBody.ok).toBe(true);
    expect(dismissBody.resumed).toBe(false);
    expect(dismissBody.decision.status).toBe("dismissed");
    expect(hub.orchestrator.getSession(sess2.id)!.turnCount).toBe(turnsBeforeDismiss);

    // 7. Rollback & Delete session cleanly supersede/remove pending decisions
    const sess3 = hub.orchestrator.createSession({ botId: botL1.id, title: "Rollback Cleanup" });
    const t3 = hub.orchestrator.submitTurn({
      callerId: "web",
      requestId: "dec-rb-1",
      sessionId: sess3.id,
      cwd: dir,
      userPrompt: "Turn 1",
    });
    const ask3 = await callMcpTool(baseUrl, hub, sess3.id, "nous_ask_decision", {
      title: "Pending before rollback",
      question: "Proceed?",
      options: [{ label: "Go" }, { label: "Stop" }],
    });
    const decId3 = String(ask3.data?.decisionId);
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess3.id,
      runId: t3.runId,
      generation: t3.generation,
      event: { type: "done", finalText: "Done turn 1" },
    });
    expect(hub.orchestrator.listPendingDecisions({ sessionId: sess3.id })).toHaveLength(1);

    hub.orchestrator.prepareRollback({
      sessionId: sess3.id,
      targetTurn: 0,
      supportsNativeRollback: false,
      restoreSkippedReason: "no_worktree",
    });
    expect(hub.orchestrator.getDecisionRequest(decId3)?.status).toBe("superseded");
    expect(hub.orchestrator.listPendingDecisions({ sessionId: sess3.id })).toHaveLength(0);

    // Delete session removes decision rows completely
    const sess4 = hub.orchestrator.createSession({ botId: botL1.id, title: "Delete Cleanup" });
    const ask4 = await callMcpTool(baseUrl, hub, sess4.id, "nous_ask_decision", {
      title: "Pending before delete",
      question: "Delete me?",
      options: [{ label: "Yes" }, { label: "No" }],
    });
    const decId4 = String(ask4.data?.decisionId);
    hub.orchestrator.deleteSession(sess4.id);
    expect(hub.orchestrator.getDecisionRequest(decId4)).toBeNull();
  });

  // ==================== PART 3: Cache-Safe Session-Frozen MCP toolGroups Pruning ====================

  it("Part 3: enforces L0 visibility filtering, explicit toolGroups + TOOL_NOT_ENABLED_FOR_SESSION, desktopCua auto-exclusion, ASCII sort, and byte-stable KV cache immutability", async () => {
    const { hub, baseUrl, wsNodeUrl, dir, token } = await startHub();
    // Connect a node WITHOUT desktopCua initially
    await connectMockNode({
      wsUrl: wsNodeUrl,
      nodeId: "node-no-cua",
      allowedRoots: [dir],
      capabilities: { agentBrowser: true },
    });

    const defaultBot = hub.orchestrator.createBot({
      name: "default-bot",
      defaultNodeId: "node-no-cua",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const gitCoderBot = hub.orchestrator.createBot({
      name: "git-coder-bot",
      defaultNodeId: "node-no-cua",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
      toolGroups: ["git"], // `core` is always auto-included
    });
    const l0Bot = hub.orchestrator.createBot({
      name: "l0-reader-bot",
      defaultNodeId: "node-no-cua",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L0",
    });

    const defaultSess = hub.orchestrator.createSession({ botId: defaultBot.id });
    const gitSess = hub.orchestrator.createSession({ botId: gitCoderBot.id });
    const l0Sess = hub.orchestrator.createSession({ botId: l0Bot.id });

    // 1. MCP initialize MUST advertise listChanged: false
    const initRes = await mcpRequest(baseUrl, hub, defaultSess.id, "initialize");
    expect(
      (initRes.json.result as { capabilities?: { tools?: { listChanged?: boolean } } })
        ?.capabilities?.tools?.listChanged,
    ).toBe(false);

    // 2. PR 2 Cache-Safe MCP Unfreeze: ALL 10 standard MCP groups (including computer & mobile)
    //    are enabled by default for all bots regardless of transient node capabilities, in strict ASCII order!
    const defaultListBefore = await mcpRequest(baseUrl, hub, defaultSess.id, "tools/list");
    const defaultToolsBefore = (
      defaultListBefore.json.result as { tools: Array<{ name: string; description: string }> }
    ).tools;
    const defaultNamesBefore = defaultToolsBefore.map((t) => t.name);
    expect(defaultNamesBefore.filter((n) => n.startsWith("nous_computer_"))).toHaveLength(14);
    expect(defaultNamesBefore.filter((n) => n.startsWith("nous_mobile_"))).toHaveLength(7);
    expect(defaultNamesBefore).toContain("nous_schedule_wakeup");
    expect(defaultNamesBefore).toContain("nous_ask_decision");
    expect(defaultNamesBefore).toContain("nous_browser_open");
    expect(defaultNamesBefore).not.toContain("nous_lifecycle_manage");
    // Strict deterministic ASCII sort
    const sortedDefault = [...defaultNamesBefore].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(defaultNamesBefore).toEqual(sortedDefault);

    // Opt-in lifecycle tool remains blocked unless allowLifecycleTools is enabled on the bot
    const blockedLifecycle = await callMcpTool(
      baseUrl,
      hub,
      defaultSess.id,
      "nous_lifecycle_manage",
      { action: "status" },
    );
    expect(blockedLifecycle.isError).toBe(true);
    expect(blockedLifecycle.text).toContain("TOOL_NOT_ENABLED_FOR_SESSION");

    // 3. Legacy frozen `effective_tool_groups_json` (e.g. `["core","git"]`) is ignored for the 10 standard groups
    //    on bots without explicit `bot.toolGroups`, while bots WITH explicit `bot.toolGroups` enforce their static allowlist (+ `core`).
    hub.coreDb.db
      .prepare("UPDATE sessions SET effective_tool_groups_json = ? WHERE id = ?")
      .run(JSON.stringify(["core", "git"]), defaultSess.id);
    const defaultListWithLegacyFrozen = await mcpRequest(baseUrl, hub, defaultSess.id, "tools/list");
    const defaultNamesWithLegacyFrozen = (
      defaultListWithLegacyFrozen.json.result as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(defaultNamesWithLegacyFrozen).toEqual(defaultNamesBefore);

    // `gitCoderBot` explicitly configured `toolGroups: ["git"]` -> exposes ONLY `core` + `git` (KV-cache safe static allowlist)
    const gitListBefore = await mcpRequest(baseUrl, hub, gitSess.id, "tools/list");
    const gitNamesBefore = (
      gitListBefore.json.result as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(gitNamesBefore).toContain("nous_knowledge_search");
    expect(gitNamesBefore).toContain("nous_worktree_list");
    expect(gitNamesBefore).not.toContain("nous_browser_open");
    expect(gitNamesBefore).not.toContain("nous_schedule_wakeup");
    expect(gitNamesBefore.filter((n) => n.startsWith("nous_computer_"))).toHaveLength(0);
    expect(gitNamesBefore.filter((n) => n.startsWith("nous_mobile_"))).toHaveLength(0);
    const blockedByBotGroup = await callMcpTool(baseUrl, hub, gitSess.id, "nous_browser_open", {
      profileId: "work",
      url: "https://example.com",
    });
    expect(blockedByBotGroup.isError).toBe(true);
    expect(blockedByBotGroup.text).toContain("TOOL_GROUP_DISABLED");

    // 4. Owner switching between full_access <-> read_only keeps byte-for-byte IDENTICAL tools/list
    //    (KV cache stability!), while invokeTool enforces read_only live; ONLY non-owner-locked guest sessions filter tools/list!
    const l0ListRes = await mcpRequest(baseUrl, hub, l0Sess.id, "tools/list");
    expect(l0ListRes.rawText).toBe(defaultListBefore.rawText);
    const l0WriteBlocked = await callMcpTool(baseUrl, hub, l0Sess.id, "nous_schedule_wakeup", {
      delaySeconds: 60,
      reason: "test",
    });
    expect(l0WriteBlocked.isError).toBe(true);
    expect(l0WriteBlocked.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const guestLockedSess = hub.orchestrator.createSession({
      botId: l0Bot.id,
      ownerLockedReadonly: true,
    });
    const guestListRes = await mcpRequest(baseUrl, hub, guestLockedSess.id, "tools/list");
    const guestTools = (
      guestListRes.json.result as { tools: Array<{ name: string; description: string }> }
    ).tools;
    expect(guestTools.length).toBeGreaterThan(0);
    for (const t of guestTools) {
      expect(t.description.startsWith("[L0] ")).toBe(true);
    }
    const guestNames = guestTools.map((t) => t.name);
    expect(guestNames).toContain("nous_knowledge_search");
    expect(guestNames).toContain("nous_schedule_list");
    expect(guestNames).not.toContain("nous_schedule_wakeup");
    expect(guestNames).not.toContain("nous_ask_decision");
    expect(guestNames).not.toContain("nous_channel_send");
    expect(guestNames).not.toContain("nous_browser_open");

    // 5. CACHE-STABILITY TEST: connect a Desktop CUA node & toggle Owner session permissionMode mid-session!
    await connectMockNode({
      wsUrl: wsNodeUrl,
      nodeId: "node-with-cua",
      allowedRoots: [dir],
      capabilities: { desktopCua: SAMPLE_DESKTOP_CUA_CAPS },
    });

    hub.orchestrator.updateSession(defaultSess.id, { permissionMode: "read_only" });
    const defaultListAfterRo = await mcpRequest(baseUrl, hub, defaultSess.id, "tools/list");
    expect(defaultListAfterRo.rawText).toBe(defaultListBefore.rawText);
    hub.orchestrator.updateSession(defaultSess.id, { permissionMode: "full_access" });
    const defaultListAfterFa = await mcpRequest(baseUrl, hub, defaultSess.id, "tools/list");
    expect(defaultListAfterFa.rawText).toBe(defaultListBefore.rawText);

    // Enabling allowLifecycleTools on a bot exposes nous_lifecycle_manage while still honoring static bot.toolGroups
    const patchGitBotRes = await fetch(
      `${baseUrl}/api/v1/bots/${encodeURIComponent(gitCoderBot.id)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ allowLifecycleTools: true }),
      },
    );
    expect(patchGitBotRes.status).toBe(200);

    const freshGitSess = hub.orchestrator.createSession({ botId: gitCoderBot.id });
    const freshGitList = await mcpRequest(baseUrl, hub, freshGitSess.id, "tools/list");
    const freshGitNames = (
      freshGitList.json.result as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(freshGitNames).toContain("nous_lifecycle_manage");
    expect(freshGitNames).toContain("nous_worktree_list");
    expect(freshGitNames).toContain("nous_knowledge_search");
    expect(freshGitNames).not.toContain("nous_browser_open");
    expect(freshGitNames.filter((n) => n.startsWith("nous_computer_"))).toHaveLength(0);
    expect(freshGitNames).toEqual([...freshGitNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

    const patchDefaultBotRes = await fetch(
      `${baseUrl}/api/v1/bots/${encodeURIComponent(defaultBot.id)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ allowLifecycleTools: true }),
      },
    );
    expect(patchDefaultBotRes.status).toBe(200);

    const freshDefaultSess = hub.orchestrator.createSession({ botId: defaultBot.id });
    const freshDefaultList = await mcpRequest(baseUrl, hub, freshDefaultSess.id, "tools/list");
    const freshDefaultNames = (
      freshDefaultList.json.result as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(freshDefaultNames.filter((n) => n.startsWith("nous_computer_"))).toHaveLength(14);
    expect(freshDefaultNames.filter((n) => n.startsWith("nous_mobile_"))).toHaveLength(7);
    expect(freshDefaultNames).toContain("nous_lifecycle_manage");
    expect(freshDefaultNames).toContain("nous_browser_open");
    expect(freshDefaultNames).toContain("nous_ask_decision");
    expect(freshDefaultNames).toContain("nous_schedule_wakeup");
    expect(freshDefaultNames).toEqual(
      [...freshDefaultNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
});
