import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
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
  activeRuns?: Array<{ sessionId: string; runId: string; generation: number }>;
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
              activeRuns: opts.activeRuns ?? [],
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
    sendEvent(params) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session.event",
          params,
        }),
      );
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

describe("Wave 3.5 — Unconsumed user_steer Recovery & Usage Telemetry", () => {
  it("recovers unconsumed prompt_followup user_steer with freshly re-signed artifacts across interrupted_unknown reconcile (exact-once)", async () => {
    const dir = makeTempDir("nous-w35-reconcile-");
    const keys = generateEd25519KeyPair();
    const hub = new HubServer({
      dbPath: join(dir, "core.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      defaultCwd: dir,
      outboxPollMs: 30,
      lifecycleResumeDelayMs: 0,
    });
    cleanupHubs.push(hub);
    await hub.start();

    const receivedTurns: Array<Record<string, unknown>> = [];
    const receivedSteers: Array<Record<string, unknown>> = [];

    const node1 = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-steer-1",
      allowedRoots: [dir],
      keys,
      onTurn: (p) => receivedTurns.push(p),
      onSteer: (p) => {
        receivedSteers.push(p);
        return { delivered: true, mode: "prompt_followup" };
      },
    });

    const bot = hub.orchestrator.createBot({
      id: "bot-steer",
      name: "SteerBot",
      defaultNodeId: "node-steer-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Steer Recovery Test",
    });

    // Upload a real image artifact so we can verify freshly re-signed ArtifactRef[] on recovery
    const imgBytes = Buffer.from("fake-png-image-payload-for-w35", "utf-8");
    const artMeta = hub.artifacts.put({
      data: imgBytes,
      mimeType: "image/png",
      sessionId: session.id,
    });

    // 1. Submit initial turn
    const turnRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ userPrompt: "Initial long-running task", cwd: dir }),
    });
    expect(turnRes.status).toBe(202);
    await waitFor(() => receivedTurns.length === 1);

    // 2. Send a mid-turn user_steer with attachment while turn #1 is running
    const steerRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/steer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({
        text: "Please also check the attached screenshot!",
        artifacts: [{ artifactId: artMeta.id, filename: "bug.png" }],
      }),
    });
    expect(steerRes.status).toBe(200);
    const steerJson = (await steerRes.json()) as { ok: boolean; mode: string; steerId: string };
    expect(steerJson.ok).toBe(true);
    expect(steerJson.mode).toBe("prompt_followup");
    expect(steerJson.steerId).toMatch(/^str_/);
    expect(receivedSteers).toHaveLength(1);
    expect(receivedSteers[0]!.steerId).toBe(steerJson.steerId);

    // 3. Simulate abrupt node disconnect BEFORE queuedSteers drains (no steer_consumed, no done)
    await node1.close();

    // 4. Node reconnects with activeRuns: [] -> reconcile marks run #1 interrupted_unknown
    //    and MUST recover & dispatch the unconsumed steer as a new durable user_msg turn!
    const node2 = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-steer-1",
      allowedRoots: [dir],
      keys,
      activeRuns: [],
      onTurn: (p) => receivedTurns.push(p),
    });

    await waitFor(() => receivedTurns.length === 2);
    const recoveredTurn = receivedTurns[1]!;
    expect(String(recoveredTurn.userPrompt)).toContain("Please also check the attached screenshot!");
    const userMsgEvents = hub.orchestrator
      .listSessionEvents(session.id, 100)
      .filter((e) => e.kind === "user_msg");
    expect((userMsgEvents[userMsgEvents.length - 1]!.payload as { text?: string }).text).toBe(
      "Please also check the attached screenshot!",
    );
    const recoveredArts = recoveredTurn.artifacts as Array<{
      artifactId: string;
      filename?: string;
      downloadUrl?: string;
      sha256: string;
    }>;
    expect(Array.isArray(recoveredArts)).toBe(true);
    expect(recoveredArts).toHaveLength(1);
    expect(recoveredArts[0]!.artifactId).toBe(artMeta.id);
    expect(recoveredArts[0]!.sha256).toBe(artMeta.sha256);
    expect(recoveredArts[0]!.downloadUrl).toContain(`/api/v1/artifacts/${artMeta.id}?token=`);

    // Verify freshly signed artifact downloadUrl actually works over HTTP!
    const dlRes = await fetch(recoveredArts[0]!.downloadUrl!);
    expect(dlRes.status).toBe(200);
    expect(Buffer.from(await dlRes.arrayBuffer()).toString("utf-8")).toBe(
      "fake-png-image-payload-for-w35",
    );

    // Complete recovered turn #2 cleanly
    node2.sendEvent({
      sessionId: session.id,
      runId: String(recoveredTurn.runId),
      generation: Number(recoveredTurn.generation),
      seq: 1,
      event: {
        type: "usage",
        inputTokens: 500,
        cachedTokens: 100,
        outputTokens: 240,
        generationMs: 2_500,
        ttftMs: 650,
      },
    });
    node2.sendEvent({
      sessionId: session.id,
      runId: String(recoveredTurn.runId),
      generation: Number(recoveredTurn.generation),
      seq: 2,
      event: { type: "done", finalText: "Handled recovered steer!" },
    });

    await waitFor(() => hub.orchestrator.getSession(session.id)?.status === "idle");

    // 5. Verify durable events contain steer_recovered and usage.{generationMs, ttftMs}
    const events = hub.orchestrator.listSessionEvents(session.id, 100);
    expect(events.some((e) => e.kind === "steer_recovered")).toBe(true);
    const usageEvt = events.find((e) => e.kind === "usage");
    expect(usageEvt).toBeDefined();
    expect((usageEvt!.payload as Record<string, unknown>).generationMs).toBe(2_500);
    expect((usageEvt!.payload as Record<string, unknown>).ttftMs).toBe(650);

    // 6. Reconnect again -> exact-once guarantee (NEVER re-dispatches recovered steer!)
    await node2.close();
    await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-steer-1",
      allowedRoots: [dir],
      keys,
      activeRuns: [],
      onTurn: (p) => receivedTurns.push(p),
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(receivedTurns).toHaveLength(2);
  });

  it("defers unconsumed user_steers until [LIFECYCLE_REPORT] resume turn finishes after Hub restart, preserving order & artifacts", async () => {
    const dir = makeTempDir("nous-w35-lifecycle-");
    const dbPath = join(dir, "core.db");
    const artifactDir = join(dir, "artifacts");
    const knowledgeDir = join(dir, "knowledge");
    const keys = generateEd25519KeyPair();

    // --- Hub instance #1 (before restart) ---
    const hub1 = new HubServer({
      dbPath,
      artifactDir,
      knowledgeDir: knowledgeDir,
      port: 0,
      defaultCwd: dir,
      outboxPollMs: 30,
      lifecycleResumeDelayMs: 0,
      hubVersion: "0.9.9",
    });
    cleanupHubs.push(hub1);
    await hub1.start();

    const turnsBefore: Array<Record<string, unknown>> = [];
    const nodeBefore = await connectMockNode({
      wsUrl: hub1.wsNodeUrl,
      nodeId: "node-lc-1",
      allowedRoots: [dir],
      keys,
      onTurn: (p) => turnsBefore.push(p),
      onSteer: () => ({ delivered: true, mode: "prompt_followup" }),
    });

    const bot = hub1.orchestrator.createBot({
      id: "bot-lc",
      name: "LifecycleBot",
      defaultNodeId: "node-lc-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const session = hub1.orchestrator.createSession({
      botId: bot.id,
      title: "Lifecycle Steer Recovery",
    });
    const art = hub1.artifacts.put({
      data: Buffer.from("lifecycle-attachment", "utf-8"),
      mimeType: "image/png",
      sessionId: session.id,
    });

    // Submit turn #1
    await fetch(`${hub1.baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub1.apiToken}`,
      },
      body: JSON.stringify({ userPrompt: "Upgrade Hub now", cwd: dir }),
    });
    await waitFor(() => turnsBefore.length === 1);

    // Record a pending lifecycle report (simulating nous_lifecycle_manage before restart)
    hub1.orchestrator.createPendingLifecycleReport({
      id: "lcr_w35_restart",
      action: "restart",
      profile: "default",
      sourceKind: "restart_only",
      fromVersion: "0.9.9",
      targetRef: "0.10.0",
      originSessionId: session.id,
      originBotId: bot.id,
      status: "succeeded",
      summaryMd: "Restart verified",
    });

    // User sends TWO steers while the pre-restart turn is still running
    await fetch(`${hub1.baseUrl}/api/v1/sessions/${session.id}/steer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub1.apiToken}`,
      },
      body: JSON.stringify({
        text: "First follow-up instruction",
        artifacts: [{ artifactId: art.id, filename: "first.png" }],
      }),
    });
    await fetch(`${hub1.baseUrl}/api/v1/sessions/${session.id}/steer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub1.apiToken}`,
      },
      body: JSON.stringify({
        text: "Second follow-up instruction",
      }),
    });

    // Shut down Hub #1 & node (simulating restart)
    await nodeBefore.close();
    await hub1.stop();

    // --- Hub instance #2 (after restart on new version) ---
    const hub2 = new HubServer({
      dbPath,
      artifactDir,
      knowledgeDir: knowledgeDir,
      port: 0,
      defaultCwd: dir,
      outboxPollMs: 30,
      lifecycleResumeDelayMs: 0,
      hubVersion: "0.10.0",
    });
    cleanupHubs.push(hub2);
    await hub2.start();

    const turnsAfter: Array<Record<string, unknown>> = [];
    const nodeAfter = await connectMockNode({
      wsUrl: hub2.wsNodeUrl,
      nodeId: "node-lc-1",
      allowedRoots: [dir],
      keys,
      activeRuns: [],
      onTurn: (p) => turnsAfter.push(p),
    });

    // Reconcile retired run #1 -> unconsumed steers must WAIT while pending lifecycle report is unconsumed
    await new Promise((r) => setTimeout(r, 150));
    expect(turnsAfter).toHaveLength(0);
    expect(hub2.orchestrator.listPendingSteerRecoveries(session.id)).toHaveLength(2);

    // Now run startup lifecycle report consumption -> dispatches [LIFECYCLE_REPORT] FIRST!
    const lcRes = await hub2.reconcileAndConsumePendingLifecycleReports();
    expect(lcRes.resumedSessionIds).toEqual([session.id]);

    await waitFor(() => turnsAfter.length === 1);
    const lcTurn = turnsAfter[0]!;
    expect(String(lcTurn.userPrompt)).toContain("[LIFECYCLE_REPORT");
    expect(String(lcTurn.userPrompt)).toContain("lcr_w35_restart");

    // Complete the [LIFECYCLE_REPORT] turn -> immediately triggers recovered steers turn!
    nodeAfter.sendEvent({
      sessionId: session.id,
      runId: String(lcTurn.runId),
      generation: Number(lcTurn.generation),
      seq: 1,
      event: { type: "done", finalText: "Restart confirmed healthy!" },
    });

    await waitFor(() => turnsAfter.length === 2);
    const recoveredTurn = turnsAfter[1]!;
    expect(String(recoveredTurn.userPrompt)).toContain(
      "First follow-up instruction\n\nSecond follow-up instruction",
    );
    const afterUserMsgs = hub2.orchestrator
      .listSessionEvents(session.id, 100)
      .filter((e) => e.kind === "user_msg");
    expect((afterUserMsgs[afterUserMsgs.length - 1]!.payload as { text?: string }).text).toBe(
      "First follow-up instruction\n\nSecond follow-up instruction",
    );
    const arts = recoveredTurn.artifacts as Array<{ artifactId: string; downloadUrl?: string }>;
    expect(arts).toHaveLength(1);
    expect(arts[0]!.artifactId).toBe(art.id);
    expect(arts[0]!.downloadUrl).toContain(`/api/v1/artifacts/${art.id}?token=`);
    expect(hub2.orchestrator.listPendingSteerRecoveries(session.id)).toHaveLength(0);
  });

  it("never recovers steers that were already acknowledged via steer_consumed", async () => {
    const dir = makeTempDir("nous-w35-consumed-");
    const keys = generateEd25519KeyPair();
    const hub = new HubServer({
      dbPath: join(dir, "core.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      defaultCwd: dir,
      outboxPollMs: 30,
      lifecycleResumeDelayMs: 0,
    });
    cleanupHubs.push(hub);
    await hub.start();

    const receivedTurns: Array<Record<string, unknown>> = [];
    const node1 = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-cons-1",
      allowedRoots: [dir],
      keys,
      onTurn: (p) => receivedTurns.push(p),
      onSteer: () => ({ delivered: true, mode: "prompt_followup" }),
    });

    const bot = hub.orchestrator.createBot({
      id: "bot-cons",
      name: "ConsumedBot",
      defaultNodeId: "node-cons-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const session = hub.orchestrator.createSession({ botId: bot.id, title: "Partial Consume" });

    await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ userPrompt: "Run step 1", cwd: dir }),
    });
    await waitFor(() => receivedTurns.length === 1);
    const turn1 = receivedTurns[0]!;

    const s1 = (await (
      await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/steer`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${hub.apiToken}`,
        },
        body: JSON.stringify({ text: "Already consumed steer" }),
      })
    ).json()) as { steerId: string };

    await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/steer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ text: "Still unconsumed steer" }),
    });

    // Node emits steer_consumed for steer #1 ONLY, then crashes before steer #2 drains
    node1.sendEvent({
      sessionId: session.id,
      runId: String(turn1.runId),
      generation: Number(turn1.generation),
      seq: 1,
      event: {
        type: "steer_consumed",
        steerId: s1.steerId,
        mode: "prompt_followup",
        consumedAt: Date.now(),
      },
    });
    await waitFor(() =>
      hub.orchestrator.listSessionEvents(session.id, 50).some((e) => e.kind === "steer_consumed"),
    );

    await node1.close();
    await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-cons-1",
      allowedRoots: [dir],
      keys,
      activeRuns: [],
      onTurn: (p) => receivedTurns.push(p),
    });

    await waitFor(() => receivedTurns.length === 2);
    expect(String(receivedTurns[1]!.userPrompt)).toContain("Still unconsumed steer");
    expect(String(receivedTurns[1]!.userPrompt)).not.toContain("Already consumed steer");
  });

  it("forwards strategy='interrupt', upgrades existing queued steerId without duplicate user_steer events, and recovers crashed cancel_redirect steers", async () => {
    const dir = makeTempDir("nous-hub-cancel-redirect-");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
    });
    cleanupHubs.push(hub);
    await hub.start();

    const keys = generateEd25519KeyPair();
    const receivedTurns: Array<Record<string, unknown>> = [];
    const receivedSteers: Array<Record<string, unknown>> = [];
    const node1 = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-cr-1",
      allowedRoots: [dir],
      keys,
      onTurn: (p) => receivedTurns.push(p),
      onSteer: (p) => {
        receivedSteers.push(p);
        return {
          delivered: true,
          mode: p.strategy === "interrupt" ? "cancel_redirect" : "prompt_followup",
        };
      },
    });

    const bot = hub.orchestrator.createBot({
      id: "bot-cr",
      name: "CancelRedirectBot",
      defaultNodeId: "node-cr-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      homeDir: dir,
    });
    const session = hub.orchestrator.createSession({ botId: bot.id, title: "Cancel Redirect Test" });

    // Check native capabilities surfaces honest supportsSteer: false for codex-acp
    const capRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/native-capabilities`, {
      headers: { authorization: `Bearer ${hub.apiToken}` },
    });
    expect(capRes.status).toBe(200);
    const capJson = (await capRes.json()) as { supportsSteer?: boolean };
    expect(capJson.supportsSteer).toBe(false);

    // Start active turn
    await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/turns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ userPrompt: "Long step", cwd: dir }),
    });
    await waitFor(() => receivedTurns.length === 1);
    const turn1 = receivedTurns[0]!;

    // 1. Send initial prompt_followup steer
    const steer1Res = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/steer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ text: "Redirect now please" }),
    });
    expect(steer1Res.status).toBe(200);
    const steer1 = (await steer1Res.json()) as { ok: boolean; steerId: string; mode: string };
    expect(steer1.mode).toBe("prompt_followup");

    // 2. Upgrade the existing queued steerId to strategy="interrupt" -> NO duplicate user_steer event!
    const upgradeRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/steer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ steerId: steer1.steerId, strategy: "interrupt" }),
    });
    expect(upgradeRes.status).toBe(200);
    const upgradeJson = (await upgradeRes.json()) as {
      ok: boolean;
      steerId: string;
      mode: string;
      upgraded?: boolean;
    };
    expect(upgradeJson.ok).toBe(true);
    expect(upgradeJson.steerId).toBe(steer1.steerId);
    expect(upgradeJson.mode).toBe("cancel_redirect");
    expect(upgradeJson.upgraded).toBe(true);
    expect(receivedSteers[1]).toMatchObject({
      steerId: steer1.steerId,
      text: "Redirect now please",
      strategy: "interrupt",
    });

    const steerEventsAfterUpgrade = hub.orchestrator
      .listSessionEvents(session.id, 50)
      .filter((e) => e.kind === "user_steer");
    expect(steerEventsAfterUpgrade).toHaveLength(1);

    // 3. Emit steer_consumed for steer1 -> subsequent upgrade attempt must return 409 STEER_ALREADY_CONSUMED
    node1.sendEvent({
      sessionId: session.id,
      runId: String(turn1.runId),
      generation: Number(turn1.generation),
      seq: 1,
      event: {
        type: "steer_consumed",
        steerId: steer1.steerId,
        mode: "cancel_redirect",
        consumedAt: Date.now(),
      },
    });
    await waitFor(() =>
      hub.orchestrator.listSessionEvents(session.id, 50).some((e) => e.kind === "steer_consumed"),
    );

    const dupUpgrade = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/steer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ steerId: steer1.steerId, strategy: "interrupt" }),
    });
    expect(dupUpgrade.status).toBe(409);

    // 4. Send a direct cancel_redirect steer and abruptly disconnect before steer_consumed -> MUST recover!
    const directRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${session.id}/steer`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hub.apiToken}`,
      },
      body: JSON.stringify({ text: "Recoverable cancel redirect", strategy: "interrupt" }),
    });
    expect(directRes.status).toBe(200);
    const directJson = (await directRes.json()) as { mode: string };
    expect(directJson.mode).toBe("cancel_redirect");

    await node1.close();
    await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-cr-1",
      allowedRoots: [dir],
      keys,
      activeRuns: [],
      onTurn: (p) => receivedTurns.push(p),
    });

    await waitFor(() => receivedTurns.length === 2);
    expect(String(receivedTurns[1]!.userPrompt)).toContain("Recoverable cancel redirect");
    expect(String(receivedTurns[1]!.userPrompt)).not.toContain("Redirect now please");
  });
});
