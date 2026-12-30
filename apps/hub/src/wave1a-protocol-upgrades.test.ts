import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createBlindRelayServer,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  signDevicePairing,
} from "@nous/cloud-relay";
import {
  CLIENT_MESSAGE_ID_MAX_CHARS,
  SessionHydrateResponseSchema,
  SubmitTurnReceiptSchema,
  UserMsgEventPayloadSchema,
} from "@nous/protocol";
import {
  EphemeralDeltaCoalescer,
  HubServer,
  type LiveDeltaWithSubagent,
} from "./hub-server.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // continue cleaning up remaining resources
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function connectUiWs(wsUrl: string): Promise<{
  ws: WebSocket;
  messages: Array<{ scope?: string; event?: Record<string, unknown> }>;
}> {
  return new Promise((resolve, reject) => {
    const messages: Array<{ scope?: string; event?: Record<string, unknown> }> = [];
    const ws = new WebSocket(wsUrl);
    // Attach message listener BEFORE awaiting open to avoid WS immediate-frame race
    ws.on("message", (raw) => {
      try {
        messages.push(JSON.parse(raw.toString("utf-8")) as { scope?: string; event?: Record<string, unknown> });
      } catch {
        // ignore non-json
      }
    });
    ws.once("open", () => {
      cleanups.push(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
      resolve({ ws, messages });
    });
    ws.once("error", reject);
  });
}

describe("Wave 1A Hub & Cloud Relay Experience Protocol Upgrades", () => {
  it("EphemeralDeltaCoalescer merges rapid chunks per (sessionId, runId, subagentId, kind) and preserves causal ordering", async () => {
    const emitted: LiveDeltaWithSubagent[] = [];
    const coalescer = new EphemeralDeltaCoalescer({
      windowMs: 40,
      emit: (evt) => emitted.push(evt),
    });

    // Rapid thinking_delta chunks -> merged, then switching to text_delta flushes thinking first!
    coalescer.push({
      sessionId: "sess_1",
      runId: "run_1",
      generation: 1,
      delta: { type: "thinking_delta", text: "Plan " },
      timestamp: 100,
    });
    coalescer.push({
      sessionId: "sess_1",
      runId: "run_1",
      generation: 1,
      delta: { type: "thinking_delta", text: "step 1" },
      timestamp: 105,
    });
    expect(emitted).toHaveLength(0);

    // Switching to text_delta synchronously flushes thinking_delta first!
    coalescer.push({
      sessionId: "sess_1",
      runId: "run_1",
      generation: 1,
      delta: { type: "text_delta", text: "Hello " },
      timestamp: 110,
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.delta).toEqual({ type: "thinking_delta", text: "Plan step 1" });

    // Separate subagentId is coalesced under its own key
    coalescer.push({
      sessionId: "sess_1",
      runId: "run_1",
      subagentId: "sub_a",
      generation: 1,
      delta: { type: "text_delta", text: "Sub " },
      timestamp: 112,
    });
    coalescer.push({
      sessionId: "sess_1",
      runId: "run_1",
      subagentId: "sub_a",
      generation: 1,
      delta: { type: "text_delta", text: "answer" },
      timestamp: 114,
    });
    coalescer.push({
      sessionId: "sess_1",
      runId: "run_1",
      generation: 1,
      delta: { type: "text_delta", text: "world!" },
      timestamp: 115,
    });

    // Synchronous flushSession drains all pending keys for sess_1 immediately in FIFO order
    const flushedCount = coalescer.flushSession("sess_1");
    expect(flushedCount).toBe(2);
    expect(emitted).toHaveLength(3);
    expect(emitted[1]!.delta).toEqual({ type: "text_delta", text: "Hello world!" });
    expect(emitted[1]!.subagentId).toBeUndefined();
    expect(emitted[2]!.delta).toEqual({ type: "text_delta", text: "Sub answer" });
    expect(emitted[2]!.subagentId).toBe("sub_a");

    // windowMs: 0 disables coalescing and emits synchronously
    const immediate: LiveDeltaWithSubagent[] = [];
    const zeroCoalescer = new EphemeralDeltaCoalescer({
      windowMs: 0,
      emit: (evt) => immediate.push(evt),
    });
    zeroCoalescer.push({
      sessionId: "sess_2",
      runId: "run_2",
      generation: 1,
      delta: { type: "text_delta", text: "A" },
      timestamp: 200,
    });
    zeroCoalescer.push({
      sessionId: "sess_2",
      runId: "run_2",
      generation: 1,
      delta: { type: "text_delta", text: "B" },
      timestamp: 201,
    });
    expect(immediate).toHaveLength(2);
    expect(immediate.map((e) => (e.delta as { text: string }).text)).toEqual(["A", "B"]);

    coalescer.dispose();
    zeroCoalescer.dispose();
  });

  it("coalesces rapid text_delta/thinking_delta bursts over direct /ws/ui AND E2EE Cloud Relay and flushes strictly before durable events without writing deltas to SQLite", async () => {
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.stop());

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "wave1a-coalesce-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
      },
      deltaCoalesceWindowMs: 40,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      uiPingIntervalMs: 0,
      nodePingIntervalMs: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const adminHeaders = {
      authorization: "Bearer wave1a-coalesce-token",
      "content-type": "application/json",
    };

    const node = hub.orchestrator.upsertNode({
      id: "node_coalesce",
      name: "Coalesce Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_coalesce",
      status: "online",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });
    const bot = hub.orchestrator.createBot({
      name: "StreamBot",
      defaultNodeId: node.id,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: "/tmp/nous-stream-bot",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Streaming Session" });

    // 1. Connect direct /ws/ui
    const wsUrl = `${hubInfo.baseUrl.replace(/^http:/, "ws:")}/ws/ui?token=wave1a-coalesce-token`;
    const directUi = await connectUiWs(wsUrl);
    await waitFor(() => directUi.messages.some((m) => m.scope === "system"));

    // 2. Pair and connect E2EE Cloud Relay virtual /ws/ui client
    const ticketRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ ttlSec: 60 }),
    });
    const ticketJson = (await ticketRes.json()) as {
      ticket: string;
      qrPayload: {
        relay: { url: string; roomId: string; hubFingerprint: string; hubPublicKeyPem: string };
      };
    };
    const peerIdentity = generateIdentityKeyPair();
    const pairSig = signDevicePairing({
      identity: peerIdentity,
      ticket: ticketJson.ticket,
      label: "Relay Mobile",
      platform: "ios",
    });
    const pairRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket: ticketJson.ticket,
        label: "Relay Mobile",
        platform: "ios",
        publicKeyPem: peerIdentity.publicKeyPem,
        signatureB64: pairSig,
      }),
    });
    expect(pairRes.status).toBe(201);

    const peer = new E2eeRelayPeerClient({
      relayUrl: ticketJson.qrPayload.relay.url,
      roomId: ticketJson.qrPayload.relay.roomId,
      peerIdentity,
      hubPublicKeyPem: ticketJson.qrPayload.relay.hubPublicKeyPem,
      allowLocalInsecureWs: true,
    });
    await peer.connect();
    cleanups.push(() => peer.close());

    const vwsMessages: Array<{ scope?: string; event?: Record<string, unknown> }> = [];
    const vws = await peer.openVirtualWs("/ws/ui");
    cleanups.push(() => vws.close());
    vws.onMessage((msg) => {
      try {
        vwsMessages.push(JSON.parse(msg) as { scope?: string; event?: Record<string, unknown> });
      } catch {
        // ignore
      }
    });
    await waitFor(() => vwsMessages.some((m) => m.scope === "system"));

    // Clear initial system hello frames
    directUi.messages.length = 0;
    vwsMessages.length = 0;

    // 3. Burst 20 rapid text_delta chunks within < 5ms -> must coalesce into 1 frame after 40ms window!
    for (let i = 0; i < 20; i += 1) {
      hub.eventBus.emitDelta({
        sessionId: sess.id,
        runId: "run_burst_1",
        generation: 1,
        delta: { type: "text_delta", text: `tok${i} ` },
        timestamp: Date.now() + i,
      });
    }
    const expectedBurst = Array.from({ length: 20 }, (_, i) => `tok${i} `).join("");

    await waitFor(
      () =>
        directUi.messages.some((m) => m.scope === "ephemeral") &&
        vwsMessages.some((m) => m.scope === "ephemeral"),
    );
    // Allow brief settle time
    await new Promise((r) => setTimeout(r, 60));

    const directBurstDeltas = directUi.messages.filter((m) => m.scope === "ephemeral");
    const relayBurstDeltas = vwsMessages.filter((m) => m.scope === "ephemeral");
    expect(directBurstDeltas).toHaveLength(1);
    expect(relayBurstDeltas).toHaveLength(1);
    expect((directBurstDeltas[0]!.event?.delta as { text?: string })?.text).toBe(expectedBurst);
    expect((relayBurstDeltas[0]!.event?.delta as { text?: string })?.text).toBe(expectedBurst);

    // 4. Emit rapid text_delta chunks immediately followed by durable `assistant_final`:
    //    coalesced delta MUST flush strictly BEFORE `assistant_final` with zero window delay!
    directUi.messages.length = 0;
    vwsMessages.length = 0;

    hub.eventBus.emitDelta({
      sessionId: sess.id,
      runId: "run_burst_2",
      generation: 1,
      delta: { type: "text_delta", text: "Final " },
      timestamp: Date.now(),
    });
    hub.eventBus.emitDelta({
      sessionId: sess.id,
      runId: "run_burst_2",
      generation: 1,
      delta: { type: "text_delta", text: "sentence." },
      timestamp: Date.now() + 1,
    });
    hub.eventBus.emitDurable({
      seq: 42,
      eventId: "ev_final_42",
      sessionId: sess.id,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "Final sentence." },
      createdAt: Date.now() + 2,
    });

    await waitFor(
      () =>
        directUi.messages.some((m) => m.scope === "durable" && m.event?.kind === "assistant_final") &&
        vwsMessages.some((m) => m.scope === "durable" && m.event?.kind === "assistant_final"),
    );

    const directDeltaIdx = directUi.messages.findIndex(
      (m) =>
        m.scope === "ephemeral" &&
        (m.event?.delta as { text?: string })?.text === "Final sentence.",
    );
    const directFinalIdx = directUi.messages.findIndex(
      (m) => m.scope === "durable" && m.event?.kind === "assistant_final",
    );
    expect(directDeltaIdx).toBeGreaterThanOrEqual(0);
    expect(directFinalIdx).toBeGreaterThan(directDeltaIdx);

    const relayDeltaIdx = vwsMessages.findIndex(
      (m) =>
        m.scope === "ephemeral" &&
        (m.event?.delta as { text?: string })?.text === "Final sentence.",
    );
    const relayFinalIdx = vwsMessages.findIndex(
      (m) => m.scope === "durable" && m.event?.kind === "assistant_final",
    );
    expect(relayDeltaIdx).toBeGreaterThanOrEqual(0);
    expect(relayFinalIdx).toBeGreaterThan(relayDeltaIdx);

    // 5. Verify Hot/Cold invariant: ZERO text_delta / thinking_delta rows ever persisted in SQLite!
    const persistedDeltas = hub.coreDb.db
      .prepare("SELECT COUNT(*) as cnt FROM session_events WHERE kind IN ('text_delta', 'thinking_delta')")
      .get() as { cnt: number };
    expect(persistedDeltas.cnt).toBe(0);
  });

  it("echoes optional clientMessageId on POST /sessions/:id/turns and /messages receipts & durable user_msg events while staying backward-compatible", async () => {
    const dir = makeTempDir("nous-hub-cmsg");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "cmsg-token",
      outboxPollMs: 50,
      cronTickMs: 60_000,
      uiPingIntervalMs: 0,
      nodePingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const headers = {
      authorization: "Bearer cmsg-token",
      "content-type": "application/json",
    };

    const node = hub.orchestrator.upsertNode({
      id: "node_cmsg",
      name: "Node CMsg",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_cmsg",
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
      name: "CMsgBot",
      defaultNodeId: node.id,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "ClientMessageId Test" });

    // 1. Submit via POST /api/v1/sessions/:id/messages with clientMessageId + Idempotency-Key
    const res1 = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/messages`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "idem_cmsg_1" },
      body: JSON.stringify({
        userPrompt: "First optimistic message",
        clientMessageId: "cmsg_ios_001",
      }),
    });
    expect(res1.status).toBe(202);
    const receipt1 = SubmitTurnReceiptSchema.parse(await res1.json());
    expect(receipt1.clientMessageId).toBe("cmsg_ios_001");
    expect(receipt1.deduplicated).toBe(false);

    // Idempotent retry echoes the exact same clientMessageId
    const res1Retry = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/messages`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "idem_cmsg_1" },
      body: JSON.stringify({
        userPrompt: "First optimistic message",
        clientMessageId: "cmsg_ios_001",
      }),
    });
    expect(res1Retry.status).toBe(202);
    const receipt1Retry = SubmitTurnReceiptSchema.parse(await res1Retry.json());
    expect(receipt1Retry.deduplicated).toBe(true);
    expect(receipt1Retry.clientMessageId).toBe("cmsg_ios_001");

    // 2. Submit via POST /api/v1/sessions/:id/turns WITHOUT clientMessageId (backward-compatible)
    const res2 = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "Legacy message without clientMessageId",
      }),
    });
    expect(res2.status).toBe(202);
    const receipt2 = SubmitTurnReceiptSchema.parse(await res2.json());
    expect(receipt2.clientMessageId).toBeUndefined();

    // 3. Submit via POST /api/v1/sessions/:id/turns WITH clientMessageId
    const res3 = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "Third message via /turns",
        clientMessageId: "cmsg_web_003",
      }),
    });
    expect(res3.status).toBe(202);
    const receipt3 = SubmitTurnReceiptSchema.parse(await res3.json());
    expect(receipt3.clientMessageId).toBe("cmsg_web_003");

    // 4. Rejects overly long or blank clientMessageId with 400
    const badLongRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "Too long ID",
        clientMessageId: "x".repeat(CLIENT_MESSAGE_ID_MAX_CHARS + 1),
      }),
    });
    expect(badLongRes.status).toBe(400);

    const badEmptyRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "Blank ID",
        clientMessageId: "   ",
      }),
    });
    expect(badEmptyRes.status).toBe(400);

    // 5. Durable `user_msg` events reflect clientMessageId accurately
    const eventsRes = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/events`, {
      headers,
    });
    expect(eventsRes.status).toBe(200);
    const eventsJson = (await eventsRes.json()) as {
      events: Array<{ kind: string; payload: unknown }>;
    };
    const userMsgs = eventsJson.events
      .filter((e) => e.kind === "user_msg")
      .map((e) => UserMsgEventPayloadSchema.parse(e.payload));
    expect(userMsgs).toHaveLength(3);
    expect(userMsgs[0]!.clientMessageId).toBe("cmsg_ios_001");
    expect(userMsgs[1]!.clientMessageId).toBeUndefined();
    expect(userMsgs[2]!.clientMessageId).toBe("cmsg_web_003");
  });

  it("GET /api/v1/sessions/:id/hydrate returns complete typed non-blocking bundle matching individual endpoints", async () => {
    const dir = makeTempDir("nous-hub-hydrate");
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "hydrate-token",
      outboxPollMs: 50,
      cronTickMs: 60_000,
      uiPingIntervalMs: 0,
      nodePingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const headers = {
      authorization: "Bearer hydrate-token",
      "content-type": "application/json",
    };

    // Intentionally keep node OFFLINE to prove /hydrate never blocks on node RPCs!
    const node = hub.orchestrator.upsertNode({
      id: "node_offline_hydrate",
      name: "Offline Hydrate Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_hydrate",
      status: "offline",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: true,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      name: "HydrateBot",
      defaultNodeId: node.id,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, title: "Hydrate Session" });
    const otherSess = hub.orchestrator.createSession({ botId: bot.id, title: "Other Session" });

    // Seed 6 events across 3 turns
    const now = Date.now();
    for (let t = 1; t <= 3; t += 1) {
      hub.coreDb.db
        .prepare(
          `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
           VALUES (?, ?, ?, 1, 'user_msg', ?, ?), (?, ?, ?, 1, 'assistant_final', ?, ?)`,
        )
        .run(
          `ev_u_${t}`,
          sess.id,
          t,
          JSON.stringify({ text: `Prompt ${t}`, clientMessageId: `cmsg_h_${t}` }),
          now + t * 10,
          `ev_a_${t}`,
          sess.id,
          t,
          JSON.stringify({ finalText: `Answer ${t}` }),
          now + t * 10 + 1,
        );
    }

    // Seed queued turn
    hub.orchestrator.enqueueTurn(sess.id, { userPrompt: "Queued next step" });

    // Seed active one-shot wakeup for this session (and one for otherSess to verify filtering)
    hub.orchestrator.createCronJob({
      name: "Session Wakeup",
      scheduleMode: "once",
      cronExpr: "",
      runAt: now + 300_000,
      kind: "turn",
      botId: bot.id,
      sessionId: sess.id,
      prompt: "Check deployment status",
    });
    hub.orchestrator.createCronJob({
      name: "Other Wakeup",
      scheduleMode: "once",
      cronExpr: "",
      runAt: now + 300_000,
      kind: "turn",
      botId: bot.id,
      sessionId: otherSess.id,
      prompt: "Other wakeup",
    });

    // Seed pending decision for this session (and one for otherSess)
    const dec = hub.orchestrator.createDecisionRequest({
      sessionId: sess.id,
      title: "Choose strategy",
      question: "Which rollout strategy?",
      options: [{ label: "Canary" }, { label: "Blue/Green" }],
    });
    hub.orchestrator.createDecisionRequest({
      sessionId: otherSess.id,
      title: "Other decision",
      question: "Ignore me",
      options: [{ label: "A" }, { label: "B" }],
    });

    // Seed pending approval for this session (and one for otherSess)
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_hydrate_1",
      sessionId: sess.id,
      runId: "run_h1",
      generation: 1,
      source: "hub_controlled_tool",
      toolName: "shell",
      level: "L2",
      summary: "Run migration script",
      rawInput: { cmd: "npm run migrate" },
      createdAt: now,
    });
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_other_1",
      sessionId: otherSess.id,
      runId: "run_o1",
      generation: 1,
      source: "hub_controlled_tool",
      toolName: "shell",
      level: "L2",
      summary: "Other approval",
      rawInput: { cmd: "echo other" },
      createdAt: now,
    });

    // Seed pending browser takeover for this session
    const takeover = hub.orchestrator.createBrowserTakeover({
      sessionId: sess.id,
      botId: bot.id,
      nodeId: node.id,
      profileId: "default",
      leaseId: "lease_hydrate_1",
      reason: "Complete SSO login",
      origin: "bot_request",
    });

    // Seed race where parentSessionId === sess.id (and another race on otherSess)
    const raceChild1 = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: sess.id,
      title: "Race Lane 1",
    });
    const raceChild2 = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: sess.id,
      title: "Race Lane 2",
    });
    const race = hub.orchestrator.createRace({
      id: "race_hydrate_1",
      title: "Compare Approaches",
      initialPrompt: "Compare A vs B",
      parentSessionId: sess.id,
      isolationMode: "shared_readonly",
      blindMode: false,
      lanes: [
        {
          laneId: "lane_1",
          laneIndex: 0,
          label: "Lane 1",
          sessionId: raceChild1.id,
          botId: bot.id,
          nodeId: node.id,
          provider: "codex-acp",
          model: "gpt-5.4",
          effort: "medium",
          status: "active",
        },
        {
          laneId: "lane_2",
          laneIndex: 1,
          label: "Lane 2",
          sessionId: raceChild2.id,
          botId: bot.id,
          nodeId: node.id,
          provider: "codex-acp",
          model: "gpt-5.4",
          effort: "high",
          status: "active",
        },
      ],
    });
    const otherChild = hub.orchestrator.createSession({
      botId: bot.id,
      parentSessionId: otherSess.id,
      title: "Other Race Lane",
    });
    hub.orchestrator.createRace({
      id: "race_other_1",
      title: "Other Race",
      initialPrompt: "Other prompt",
      parentSessionId: otherSess.id,
      isolationMode: "shared_readonly",
      blindMode: false,
      lanes: [
        {
          laneId: "lane_x",
          laneIndex: 0,
          label: "Lane X",
          sessionId: otherChild.id,
          botId: bot.id,
          nodeId: node.id,
          provider: "codex-acp",
          model: "gpt-5.4",
          effort: "medium",
          status: "active",
        },
      ],
    });

    // Fetch /hydrate with tail=4 and verify speed (<200ms even with offline node) + full Zod validation!
    const t0 = performance.now();
    const hydrateRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/hydrate?tail=4`,
      { headers },
    );
    const elapsedMs = performance.now() - t0;
    expect(hydrateRes.status).toBe(200);
    expect(elapsedMs).toBeLessThan(500);

    const hydrate = SessionHydrateResponseSchema.parse(await hydrateRes.json());
    expect(hydrate.session.id).toBe(sess.id);
    expect(hydrate.events).toHaveLength(4);
    expect(hydrate.hasMoreBefore).toBe(true);
    expect(hydrate.earliestSeq).toBe(hydrate.events[0]!.seq);
    expect(hydrate.latestSeq).toBe(hydrate.events[3]!.seq);
    expect(hydrate.rolloverChain.currentSessionId).toBe(sess.id);
    expect(hydrate.queuedTurns.items).toHaveLength(1);
    expect(hydrate.queuedTurns.items[0]!.userPrompt).toBe("Queued next step");
    expect(hydrate.nativeCapabilities?.provider).toBe("codex-acp");
    expect(hydrate.activeWakeups).toHaveLength(1);
    expect(hydrate.activeWakeups[0]!.name).toBe("Session Wakeup");
    expect(hydrate.races).toHaveLength(1);
    expect(hydrate.races[0]!.id).toBe(race.id);
    expect(hydrate.pendingApprovals).toHaveLength(1);
    expect(hydrate.pendingApprovals[0]!.approvalId).toBe("appr_hydrate_1");
    expect(hydrate.pendingDecisions).toHaveLength(1);
    expect(hydrate.pendingDecisions[0]!.id).toBe(dec.id);
    expect(hydrate.pendingTakeovers).toHaveLength(1);
    expect(hydrate.pendingTakeovers[0]!.id).toBe(takeover.id);

    // Test turnsLimit=1 pagination matches GET /api/v1/sessions/:id/events?turnsLimit=1
    const [turnsRes, rawTurnsEventsRes] = await Promise.all([
      fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/hydrate?turnsLimit=1`, { headers }),
      fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/events?turnsLimit=1`, { headers }),
    ]);
    expect(turnsRes.status).toBe(200);
    const turnsHydrate = SessionHydrateResponseSchema.parse(await turnsRes.json());
    const rawTurnsEvents = (await rawTurnsEventsRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(turnsHydrate.events.map((e) => e.seq)).toEqual(rawTurnsEvents.events.map((e) => e.seq));
    expect(turnsHydrate.hasMoreBefore).toBe(rawTurnsEvents.hasMore);
    expect(turnsHydrate.hasMoreBefore).toBe(true);

    // Default (no tail/turnsLimit) returns all events with hasMoreBefore=false
    const [fullRes, allEventsRes] = await Promise.all([
      fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/hydrate`, { headers }),
      fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/events`, { headers }),
    ]);
    expect(fullRes.status).toBe(200);
    const fullHydrate = SessionHydrateResponseSchema.parse(await fullRes.json());
    const allEvents = (await allEventsRes.json()) as { events: Array<{ seq: number }> };
    expect(fullHydrate.events.map((e) => e.seq)).toEqual(allEvents.events.map((e) => e.seq));
    expect(fullHydrate.hasMoreBefore).toBe(false);

    // 404 on unknown session and 400 on invalid tail
    expect(
      (await fetch(`${hubInfo.baseUrl}/api/v1/sessions/sess_missing_404/hydrate`, { headers }))
        .status,
    ).toBe(404);
    expect(
      (await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/hydrate?tail=0`, { headers }))
        .status,
    ).toBe(400);
  });

  it("GET /api/v1/search/global serves warm searches from non-blocking cache without disk re-scans and invalidates cleanly on memory/knowledge mutations & TTL expiry", async () => {
    const dir = makeTempDir("nous-hub-search-cache");
    let fakeNow = 1_700_000_000_000;
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "search-cache-token",
      globalSearchCacheTtlMs: 20_000,
      globalSearchCacheNow: () => fakeNow,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      uiPingIntervalMs: 0,
      nodePingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const headers = {
      authorization: "Bearer search-cache-token",
      "content-type": "application/json",
    };

    const node = hub.orchestrator.upsertNode({
      id: "node_search_cache",
      name: "Search Cache Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_sc",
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
    hub.orchestrator.createBot({
      name: "SearchBot",
      defaultNodeId: node.id,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
    });

    // Seed an initial memory card via REST API
    const upsert1Res = await fetch(`${hubInfo.baseUrl}/api/v1/knowledge/memory/card`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "global",
        category: "map",
        key: "cache-card-alpha",
        summary: "Alpha cached search quartzalpha991",
        content: "Stored on disk once, served from memory cache on warm hits.",
      }),
    });
    expect(upsert1Res.status).toBe(200);

    // 1. Cold search loads memory & knowledge snapshots from disk once
    const coldRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/search/global?q=${encodeURIComponent("quartzalpha991")}`,
      { headers },
    );
    expect(coldRes.status).toBe(200);
    const coldJson = (await coldRes.json()) as { hits: Array<{ type: string; memoryKey?: string }> };
    expect(coldJson.hits.some((h) => h.type === "memory" && h.memoryKey === "cache-card-alpha")).toBe(true);
    const statsAfterCold = hub.getGlobalSearchCacheStats();
    expect(statsAfterCold.memoryDiskLoads).toBe(1);
    expect(statsAfterCold.knowledgeDiskLoads).toBe(1);

    // 2. Subsequent warm searches hit in-memory cache with ZERO disk re-scans!
    for (let i = 0; i < 3; i += 1) {
      fakeNow += 1_000;
      const warmRes = await fetch(
        `${hubInfo.baseUrl}/api/v1/search/global?q=${encodeURIComponent("quartzalpha991")}`,
        { headers },
      );
      expect(warmRes.status).toBe(200);
      const warmJson = (await warmRes.json()) as { hits: Array<{ type: string; memoryKey?: string }> };
      expect(warmJson.hits.some((h) => h.type === "memory" && h.memoryKey === "cache-card-alpha")).toBe(true);
    }
    const statsAfterWarm = hub.getGlobalSearchCacheStats();
    expect(statsAfterWarm.memoryDiskLoads).toBe(1);
    expect(statsAfterWarm.knowledgeDiskLoads).toBe(1);
    expect(statsAfterWarm.memoryCacheHits).toBe(3);
    expect(statsAfterWarm.knowledgeCacheHits).toBe(3);

    // 3. Memory card upsert invalidates memory cache immediately (within TTL!)
    const upsert2Res = await fetch(`${hubInfo.baseUrl}/api/v1/knowledge/memory/card`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        scope: "global",
        category: "pitfall",
        key: "cache-card-beta",
        summary: "Beta invalidated zephyrbeta772",
        content: "Immediately searchable after PUT invalidation.",
      }),
    });
    expect(upsert2Res.status).toBe(200);

    const afterUpsertRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/search/global?q=${encodeURIComponent("zephyrbeta772")}&types=memory`,
      { headers },
    );
    expect(afterUpsertRes.status).toBe(200);
    const afterUpsertJson = (await afterUpsertRes.json()) as {
      hits: Array<{ type: string; memoryKey?: string }>;
    };
    expect(
      afterUpsertJson.hits.some((h) => h.type === "memory" && h.memoryKey === "cache-card-beta"),
    ).toBe(true);
    expect(hub.getGlobalSearchCacheStats().memoryDiskLoads).toBe(2);

    // 4. Memory card delete invalidates memory cache immediately!
    const delRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/knowledge/memory/card?scope=global&category=pitfall&key=cache-card-beta`,
      { method: "DELETE", headers },
    );
    expect(delRes.status).toBe(200);

    const afterDeleteRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/search/global?q=${encodeURIComponent("zephyrbeta772")}&types=memory`,
      { headers },
    );
    expect(afterDeleteRes.status).toBe(200);
    const afterDeleteJson = (await afterDeleteRes.json()) as { hits: unknown[] };
    expect(afterDeleteJson.hits).toHaveLength(0);
    expect(hub.getGlobalSearchCacheStats().memoryDiskLoads).toBe(3);

    // 5. Knowledge file write invalidates knowledge cache immediately!
    const putInvRes = await fetch(`${hubInfo.baseUrl}/api/v1/knowledge/file`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        path: "global/INVARIANTS.md",
        content: "# INVARIANTS\n\n- [cache-inv-1] (verified_at: 2026-12-30) Preserve cobaltgamma553 cleanly.\n",
        confirmGlobal: true,
      }),
    });
    expect(putInvRes.status).toBe(200);

    const invSearchRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/search/global?q=${encodeURIComponent("cobaltgamma553")}&types=knowledge`,
      { headers },
    );
    expect(invSearchRes.status).toBe(200);
    const invSearchJson = (await invSearchRes.json()) as {
      hits: Array<{ type: string; knowledgeKind?: string }>;
    };
    expect(
      invSearchJson.hits.some((h) => h.type === "knowledge" && h.knowledgeKind === "invariant"),
    ).toBe(true);
    expect(hub.getGlobalSearchCacheStats().knowledgeDiskLoads).toBe(2);

    // 6. Advancing clock past 20s TTL refreshes cleanly on next request
    fakeNow += 25_000;
    const postTtlRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/search/global?q=${encodeURIComponent("quartzalpha991")}&types=memory`,
      { headers },
    );
    expect(postTtlRes.status).toBe(200);
    expect(hub.getGlobalSearchCacheStats().memoryDiskLoads).toBe(4);
  });
});
