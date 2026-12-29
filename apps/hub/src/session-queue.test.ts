import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionQueueState } from "@nous/protocol";
import { generateEd25519KeyPair, HubServer, signChallenge } from "./index.js";

const cleanupHubs: HubServer[] = [];
const cleanupSockets: WebSocket[] = [];
const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function waitFor<T>(
  fn: () => T | null | undefined | false,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(async () => {
  for (const ws of cleanupSockets.splice(0, cleanupSockets.length)) {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  for (const hub of cleanupHubs.splice(0, cleanupHubs.length)) {
    await hub.stop().catch(() => undefined);
  }
  for (const dir of cleanupDirs.splice(0, cleanupDirs.length)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

interface MockNodeConnection {
  ws: WebSocket;
  sendEvent: (params: {
    sessionId: string;
    runId: string;
    generation: number;
    seq: number;
    event: Record<string, unknown>;
  }) => void;
  close: () => Promise<void>;
}

async function connectMockNode(opts: {
  wsUrl: string;
  nodeId: string;
  allowedRoots: string[];
  keys: { publicKeyPem: string; privateKeyPem: string };
  onTurn?: (params: Record<string, unknown>) => void;
  onSteer?: (params: Record<string, unknown>) => { delivered: boolean; mode: string };
}): Promise<MockNodeConnection> {
  const ws = new WebSocket(opts.wsUrl);
  cleanupSockets.push(ws);

  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("Mock node handshake timeout")), 5_000);
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf-8")) as {
        id?: string;
        method?: string;
        params?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (frame.method === "node.challenge" && frame.params?.nonce) {
        const sig = signChallenge(String(frame.params.nonce), opts.nodeId, opts.keys.privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "reg_1",
            priority: "control",
            method: "node.register",
            params: {
              nodeId: opts.nodeId,
              name: opts.nodeId,
              platform: "linux",
              arch: "x64",
              publicKey: opts.keys.publicKeyPem,
              challengeSignature: sig,
              allowedRoots: opts.allowedRoots,
              agentVersion: "0.10.0",
              capabilities: {
                acpProviders: ["codex-acp"],
                herdrCore: false,
                agentBrowser: false,
                osSandbox: "none",
                cow: "none",
              },
              activeRuns: [],
            },
          }),
        );
        return;
      }
      if (frame.id === "reg_1") {
        clearTimeout(timer);
        if (frame.error) {
          rejectReady(new Error(frame.error.message ?? "node.register rejected"));
        } else {
          resolveReady();
        }
        return;
      }
      if (frame.method && frame.id !== undefined) {
        if (frame.method === "session.run_turn") {
          opts.onTurn?.(frame.params ?? {});
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true } }));
          return;
        }
        if (frame.method === "session.steer") {
          const result = opts.onSteer?.(frame.params ?? {}) ?? {
            delivered: true,
            mode: "prompt_followup",
          };
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
          return;
        }
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true } }));
      }
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      rejectReady(err);
    });
  });

  return {
    ws,
    sendEvent: (params) => {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          priority: "normal",
          method: "session.event",
          params,
        }),
      );
    },
    close: async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

async function startTestHub(dir: string, token = "test-queue-token") {
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(dir, "hub.sqlite"),
    artifactDir: join(dir, "artifacts"),
    knowledgeDir: join(dir, "knowledge"),
    apiToken: token,
    allowAutoEnroll: true,
    requireNodeEnrollToken: false,
    outboxPollMs: 25,
    cronTickMs: 0,
    artifactPruneIntervalMs: 0,
    dbMaintenanceIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    anomalyScanIntervalMs: 0,
    memoryGcTickMs: 0,
    lifecycleResumeDelayMs: 0,
    federationLivenessIntervalMs: 0,
  });
  await hub.start();
  cleanupHubs.push(hub);
  const baseUrl = hub.baseUrl;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  return { hub, baseUrl, headers, token };
}

describe("Hub Session Follow-Up Prompt Queue", () => {
  it("auto-dispatches queued follow-ups in FIFO order on clean turn completion and broadcasts WS updates", async () => {
    const dir = makeTempDir("nous-hub-queue-fifo-");
    const { hub, baseUrl, headers, token } = await startTestHub(dir);
    const keys = generateEd25519KeyPair();

    const dispatchedTurns: Array<{ runId: string; generation: number; userPrompt: string }> = [];
    const node = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-q1",
      allowedRoots: [dir],
      keys,
      onTurn: (p) => {
        dispatchedTurns.push({
          runId: String(p.runId ?? ""),
          generation: Number(p.generation ?? 1),
          userPrompt: String(p.userPrompt ?? ""),
        });
      },
    });

    // Attach UI WebSocket listener BEFORE mutating queue
    const uiQueueEvents: Array<{ sessionId: string; queue: SessionQueueState }> = [];
    const uiWs = new WebSocket(
      `${baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`,
    );
    cleanupSockets.push(uiWs);
    uiWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf-8")) as {
        scope?: string;
        event?: { kind?: string; sessionId?: string; queue?: SessionQueueState };
      };
      if (msg.scope === "durable" && msg.event?.kind === "session_queue_updated" && msg.event.queue) {
        uiQueueEvents.push({
          sessionId: String(msg.event.sessionId ?? ""),
          queue: msg.event.queue,
        });
      }
    });
    await new Promise<void>((resolve, reject) => {
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });

    hub.orchestrator.createBot({
      id: "bot-q1",
      name: "QueueBot",
      defaultNodeId: "node-q1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      maxDelegationDepth: 2,
      tokenBudgetPerRoot: 1_000_000,
      homeDir: dir,
      enabledSkills: [],
      skillPacks: [],
      mcpServers: [],
    });
    const sess = hub.orchestrator.createSession({ botId: "bot-q1", title: "FIFO Queue" });

    // Start turn 1 (session becomes busy)
    const t1Res = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Turn 1 active", cwd: dir }),
    });
    expect(t1Res.status).toBe(202);
    const t1 = await waitFor(() => dispatchedTurns[0]);
    expect(t1.userPrompt).toBe("Turn 1 active");

    // Enqueue 2 follow-up prompts while busy
    const q1Res = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Follow-up A", cwd: dir }),
    });
    expect(q1Res.status).toBe(201);
    const q2Res = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Follow-up B", cwd: dir }),
    });
    expect(q2Res.status).toBe(201);
    const q2Body = (await q2Res.json()) as { item: { id: string }; queue: SessionQueueState };
    expect(q2Body.queue.items).toHaveLength(2);

    // Edit & reorder item B to position 0 so B runs before A
    const patchRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/queue/${q2Body.item.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ userPrompt: "Follow-up B (edited)", position: 0 }),
    });
    expect(patchRes.status).toBe(200);

    // Finish Turn 1 cleanly -> Hub auto-dispatches "Follow-up B (edited)"
    node.sendEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      seq: 1,
      event: { type: "done", finalText: "Done with turn 1" },
    });

    const t2 = await waitFor(() => dispatchedTurns[1]);
    expect(t2.userPrompt).toContain("Follow-up B (edited)");

    // Finish Turn 2 cleanly -> Hub auto-dispatches "Follow-up A"
    node.sendEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      seq: 1,
      event: { type: "done", finalText: "Done with turn 2" },
    });

    const t3 = await waitFor(() => dispatchedTurns[2]);
    expect(t3.userPrompt).toContain("Follow-up A");

    const finalQueueRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/queue`, { headers });
    const finalQueueBody = (await finalQueueRes.json()) as { queue: SessionQueueState };
    expect(finalQueueBody.queue.items).toHaveLength(0);
    expect(finalQueueBody.queue.paused).toBe(false);

    await waitFor(() => uiQueueEvents.length >= 4);
    expect(uiQueueEvents[uiQueueEvents.length - 1]?.queue.items).toHaveLength(0);
  });

  it("pauses queue on turn error/cancel without cascading, resumes on POST /resume, and promotes to steer with zero double-execution", async () => {
    const dir = makeTempDir("nous-hub-queue-guardrails-");
    const { hub, baseUrl, headers } = await startTestHub(dir);
    const keys = generateEd25519KeyPair();

    const dispatchedTurns: Array<{ runId: string; generation: number; userPrompt: string }> = [];
    const receivedSteers: Array<{ runId: string; text: string }> = [];
    const node = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-q2",
      allowedRoots: [dir],
      keys,
      onTurn: (p) => {
        dispatchedTurns.push({
          runId: String(p.runId ?? ""),
          generation: Number(p.generation ?? 1),
          userPrompt: String(p.userPrompt ?? ""),
        });
      },
      onSteer: (p) => {
        receivedSteers.push({
          runId: String(p.runId ?? ""),
          text: String(p.text ?? ""),
        });
        return { delivered: true, mode: "prompt_followup" };
      },
    });

    hub.orchestrator.createBot({
      id: "bot-q2",
      name: "GuardBot",
      defaultNodeId: "node-q2",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      maxDelegationDepth: 2,
      tokenBudgetPerRoot: 1_000_000,
      homeDir: dir,
      enabledSkills: [],
      skillPacks: [],
      mcpServers: [],
    });
    const sess = hub.orchestrator.createSession({ botId: "bot-q2", title: "Guardrails" });

    // Start turn 1
    await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Turn 1 will fail", cwd: dir }),
    });
    const t1 = await waitFor(() => dispatchedTurns[0]);

    // Queue 2 follow-ups
    const q1 = (await (
      await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({ userPrompt: "After error step 1", cwd: dir }),
      })
    ).json()) as { item: { id: string } };
    const q2 = (await (
      await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({ userPrompt: "Promote me to steer", cwd: dir }),
      })
    ).json()) as { item: { id: string } };

    // Turn 1 ends in error -> queue MUST pause and NOT dispatch q1
    node.sendEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      seq: 1,
      event: { type: "error", code: "EXEC_FAILED", message: "Compile error", retryable: false },
    });

    const pausedQueue = await waitFor(() => {
      const q = hub.orchestrator.listSessionQueue(sess.id);
      return q.paused ? q : null;
    });
    expect(pausedQueue.pauseReason).toContain("Compile error");
    expect(pausedQueue.items).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 120));
    expect(dispatchedTurns).toHaveLength(1);

    // POST /queue/resume unpauses AND immediately dispatches q1!
    const resumeRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/queue/resume`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(resumeRes.status).toBe(200);
    const resumeBody = (await resumeRes.json()) as { dispatched: boolean; queue: SessionQueueState };
    expect(resumeBody.dispatched).toBe(true);
    expect(resumeBody.queue.paused).toBe(false);
    expect(resumeBody.queue.items.map((i) => i.id)).toEqual([q2.item.id]);

    const t2 = await waitFor(() => dispatchedTurns[1]);
    expect(t2.userPrompt).toContain("After error step 1");

    // While Turn 2 is running, promote q2 to live steer
    const promoteRes = await fetch(
      `${baseUrl}/api/v1/sessions/${sess.id}/queue/${q2.item.id}/promote-steer`,
      {
        method: "POST",
        headers,
      },
    );
    expect(promoteRes.status).toBe(200);
    const promoteBody = (await promoteRes.json()) as {
      ok: boolean;
      delivered: boolean;
      queue: SessionQueueState;
    };
    expect(promoteBody.ok).toBe(true);
    expect(promoteBody.delivered).toBe(true);
    expect(promoteBody.queue.items).toHaveLength(0);
    expect(receivedSteers).toEqual([{ runId: t2.runId, text: "Promote me to steer" }]);

    // Complete Turn 2 cleanly -> zero double-execution (no Turn 3 dispatched!)
    node.sendEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      seq: 1,
      event: { type: "done", finalText: "Finished with steer incorporated" },
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(dispatchedTurns).toHaveLength(2);

    // Verify cancel also pauses a non-empty queue
    await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Turn 3 will be cancelled", cwd: dir }),
    });
    await waitFor(() => dispatchedTurns[2]);
    await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Queued before cancel", cwd: dir }),
    });
    const cancelRes = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "owner_stop" }),
    });
    expect(cancelRes.status).toBe(200);
    const afterCancel = hub.orchestrator.listSessionQueue(sess.id);
    expect(afterCancel.paused).toBe(true);
    expect(afterCancel.pauseReason).toBe("owner_stop");
    expect(afterCancel.items).toHaveLength(1);
    expect(q1.item.id).toBeTruthy();
  });

  it("persists queued items and pause state across Hub restart", async () => {
    const dir = makeTempDir("nous-hub-queue-restart-");
    let sessionId = "";
    {
      const { hub, baseUrl, headers } = await startTestHub(dir);
      hub.orchestrator.upsertNode({
        id: "node-persist",
        name: "Persist Node",
        platform: "linux",
        arch: "x64",
        publicKey: "pub",
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: false,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
        allowedRoots: [dir],
      });
      hub.orchestrator.createBot({
        id: "bot-persist",
        name: "PersistBot",
        defaultNodeId: "node-persist",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        defaultEffort: "medium",
        permissionPolicy: "L1",
        maxDelegationDepth: 2,
        tokenBudgetPerRoot: 1_000_000,
        homeDir: dir,
        enabledSkills: [],
        skillPacks: [],
        mcpServers: [],
      });
      const sess = hub.orchestrator.createSession({ botId: "bot-persist" });
      sessionId = sess.id;

      await fetch(`${baseUrl}/api/v1/sessions/${sessionId}/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({ userPrompt: "Survives restart #1", cwd: dir }),
      });
      await fetch(`${baseUrl}/api/v1/sessions/${sessionId}/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({ userPrompt: "Survives restart #2", cwd: dir }),
      });
      hub.orchestrator.pauseSessionQueue(sessionId, "paused_before_restart");
      await hub.stop();
      cleanupHubs.pop();
    }

    // Restart Hub against the same SQLite database
    const { baseUrl, headers } = await startTestHub(dir);
    const getRes = await fetch(`${baseUrl}/api/v1/sessions/${sessionId}/queue`, { headers });
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as { queue: SessionQueueState };
    expect(body.queue.paused).toBe(true);
    expect(body.queue.pauseReason).toBe("paused_before_restart");
    expect(body.queue.items.map((i) => i.userPrompt)).toEqual([
      "Survives restart #1",
      "Survives restart #2",
    ]);
  });
});
