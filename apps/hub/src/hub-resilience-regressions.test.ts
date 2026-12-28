import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { createProxyAwarePushFetch, HubServer } from "./hub-server.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function registerPushDevice(
  hub: HubServer,
  opts: { label?: string; events: string[]; endpointUrl?: string },
) {
  const kp = generateKeyPairSync("ed25519");
  const pubPem = kp.publicKey.export({ type: "spki", format: "pem" }).toString();
  const fp = createHash("sha256").update(pubPem).digest("hex");
  const dev = hub.orchestrator.registerClientDevice({
    label: opts.label ?? "Owner iPhone",
    platform: "ios",
    publicKeyPem: pubPem,
    fingerprint: fp,
    tokenHash: createHash("sha256").update(`dev_tok_${fp.slice(0, 12)}`).digest("hex"),
    scopes: ["full"],
  });
  hub.orchestrator.upsertDevicePushChannel(dev.deviceId, {
    provider: "webhook",
    endpointUrl: opts.endpointUrl ?? "https://push.example.test/hook",
    events: opts.events as Parameters<
      HubServer["orchestrator"]["upsertDevicePushChannel"]
    >[1]["events"],
    enabled: true,
  });
  return dev;
}

function seedCriticalToolErrorLoop(hub: HubServer, sessionId: string, baseTs: number): void {
  for (let i = 1; i <= 5; i += 1) {
    const callId = `call_${sessionId}_${i}`;
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
         VALUES (?, ?, 1, 1, 'tool_call', ?, ?)`,
      )
      .run(
        `ev_tc_${sessionId}_${i}`,
        sessionId,
        JSON.stringify({ callId, name: "run_command", input: { cmd: "pnpm test" } }),
        baseTs - (6 - i) * 1000,
      );
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, created_at)
         VALUES (?, ?, 1, 1, 'tool_result', ?, 120, ?)`,
      )
      .run(
        `ev_tr_${sessionId}_${i}`,
        sessionId,
        JSON.stringify({
          callId,
          output: "Error: command failed repeatedly",
          isError: true,
          durationMs: 120,
        }),
        baseTs - (6 - i) * 1000 + 50,
      );
  }
}

async function connectSignedNode(params: {
  wsUrl: string;
  nodeId: string;
  keys: { publicKeyPem: string; privateKeyPem: string };
  activeRuns?: Array<{ runId: string; sessionId: string; generation: number; startedAt: number }>;
}): Promise<{ ws: WebSocket; reconcile: unknown }> {
  const ws = new WebSocket(params.wsUrl);
  cleanups.push(() => {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  });

  // Attach message listener BEFORE awaiting open (avoid WebSocket immediate-frame race)
  const reconcile = await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Node register timed out")), 4_000);
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        id?: string;
        method?: string;
        params?: { nonce?: string };
        result?: { ok?: boolean; reconcile?: unknown };
      };
      if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
        const sig = signChallenge(msg.params.nonce, params.nodeId, params.keys.privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "reg_1",
            priority: "control",
            method: "node.register",
            params: {
              nodeId: params.nodeId,
              name: "Test Worker Node",
              platform: "linux",
              arch: "x64",
              publicKey: params.keys.publicKeyPem,
              challengeSignature: sig,
              capabilities: {
                acpProviders: ["codex-acp"],
                herdrCore: false,
                agentBrowser: false,
                osSandbox: "none",
                cow: "none",
              },
              allowedRoots: ["/tmp"],
              activeRuns: params.activeRuns ?? [],
              bufferedEvents: [],
              pendingApprovals: [],
              activeBrowserLeases: [],
            },
          }),
        );
        return;
      }
      if (msg.id === "reg_1" && msg.result?.ok) {
        clearTimeout(timer);
        resolve(msg.result.reconcile);
        return;
      }
      if (msg.method === "session.run_turn" && typeof msg.id === "string") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
      }
    });
  });

  return { ws, reconcile };
}

describe("Hub Resilience Regressions: Anomaly Restart Storm, Proxy TLSSocket Crash, Push Cap & Reconcile Callback", () => {
  it("1. Hub restart emits 0 duplicate anomaly_critical pushes for historical open critical anomalies, and alerts only genuinely new ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-anom-restart-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "hub.sqlite");
    const knowledgeDir = join(dir, "knowledge");
    const apiToken = "nous_test_restart_anom_token";

    const pushesHub1: Array<{ body: Record<string, unknown> }> = [];
    const hub1 = new HubServer({
      dbPath,
      knowledgeDir,
      port: 0,
      apiToken,
      networkBoundary: "lan_with_relay",
      anomalyScanIntervalMs: 0,
      pushFetch: (async (_input, init) => {
        pushesHub1.push({ body: init?.body ? JSON.parse(String(init.body)) : {} });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    const started1 = await hub1.start();

    hub1.orchestrator.upsertNode({
      id: "node-1",
      name: "Local Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-node-1",
      capabilities: {
        acpProviders: ["codex-acp"],
        agentBrowser: false,
        herdrCore: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
      status: "online",
    });
    const bot = hub1.orchestrator.createBot({
      id: "bot-ops",
      name: "OpsBot",
      defaultNodeId: "node-1",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    registerPushDevice(hub1, { events: ["anomaly_critical"] });

    // Seed Session A with a critical TOOL_ERROR_LOOP and trigger scan on Hub 1
    const sessA = hub1.orchestrator.createSession({ botId: bot.id, title: "Session A" });
    seedCriticalToolErrorLoop(hub1, sessA.id, Date.now());

    const scan1Res = await fetch(`${started1.baseUrl}/api/v1/observatory/anomalies/scan`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(scan1Res.status).toBe(200);
    await hub1.flushMobilePush();
    expect(pushesHub1).toHaveLength(1);
    expect(pushesHub1[0]?.body.event).toBe("anomaly_critical");
    expect(pushesHub1[0]?.body.sessionId).toBe(sessA.id);

    // Also insert a historical pre-existing open critical anomaly row directly in SQLite (simulating legacy DB rows)
    const now = Date.now();
    hub1.coreDb.db
      .prepare(
        `INSERT INTO agent_anomalies (
           id, kind, severity, status, session_id, bot_id, fingerprint,
           title, summary, evidence_json, occurrence_count, first_seen_at, last_seen_at, alerted_at
         ) VALUES ('anom_legacy_open_1', 'FAILOVER_STORM', 'critical', 'open', ?, ?, 'fp_legacy_1',
                   'Legacy Critical Storm', 'Pre-existing open critical row', '{}', 4, ?, ?, NULL)`,
      )
      .run(sessA.id, bot.id, now - 60_000, now - 30_000);

    // Stop Hub 1 cleanly
    await hub1.stop();

    // Start Hub 2 backed by the EXACT SAME SQLite DB (new AnomalyService instance)
    const pushesHub2: Array<{ body: Record<string, unknown> }> = [];
    const hub2 = new HubServer({
      dbPath,
      knowledgeDir,
      port: 0,
      apiToken,
      networkBoundary: "lan_with_relay",
      anomalyScanIntervalMs: 0,
      pushFetch: (async (_input, init) => {
        pushesHub2.push({ body: init?.body ? JSON.parse(String(init.body)) : {} });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    cleanups.push(() => hub2.stop());
    const started2 = await hub2.start();

    // Run scanAnomalies() twice on Hub 2 -> MUST emit 0 duplicate anomaly_critical pushes!
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${started2.baseUrl}/api/v1/observatory/anomalies/scan`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
    }
    await hub2.flushMobilePush();
    expect(pushesHub2).toHaveLength(0);

    // Now seed a brand-new critical anomaly on Session B -> MUST emit exactly 1 push for Session B!
    const sessB = hub2.orchestrator.createSession({ botId: bot.id, title: "Session B" });
    seedCriticalToolErrorLoop(hub2, sessB.id, Date.now());

    const scanAfterNewRes = await fetch(`${started2.baseUrl}/api/v1/observatory/anomalies/scan`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(scanAfterNewRes.status).toBe(200);
    await hub2.flushMobilePush();

    expect(pushesHub2).toHaveLength(1);
    expect(pushesHub2[0]?.body.event).toBe("anomaly_critical");
    expect(pushesHub2[0]?.body.sessionId).toBe(sessB.id);
  });

  it("2. MobilePushService enforces per-channel concurrency cap (<= 4) and coalesces anomaly_critical bursts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-push-cap-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let activeInflight = 0;
    let peakInflight = 0;
    const delivered: Array<{ event: string; title: string; body: string }> = [];

    const slowFetch: typeof fetch = async (_input, init) => {
      activeInflight += 1;
      if (activeInflight > peakInflight) peakInflight = activeInflight;
      await new Promise((r) => setTimeout(r, 25));
      activeInflight -= 1;
      const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      delivered.push({
        event: String(parsed.event ?? ""),
        title: String(parsed.title ?? ""),
        body: String(parsed.body ?? ""),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const hub = new HubServer({
      dbPath: ":memory:",
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      apiToken: "nous_test_push_cap_token",
      networkBoundary: "lan_with_relay",
      anomalyScanIntervalMs: 0,
      pushFetch: slowFetch,
    });
    cleanups.push(() => hub.stop());
    await hub.start();

    registerPushDevice(hub, { events: ["turn_completed", "anomaly_critical"] });

    // Part A: 12 concurrent turn_completed pushes must ALL deliver while keeping peak concurrency <= 4
    const now = Date.now();
    for (let i = 1; i <= 12; i += 1) {
      hub.eventBus.emitDurable({
        seq: i,
        eventId: `ev_done_${i}`,
        sessionId: `sess_turn_${i}`,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: `Completed task #${i}` },
        createdAt: now + i,
      });
    }
    await hub.flushMobilePush();

    const turnPushes = delivered.filter((d) => d.event === "turn_completed");
    expect(turnPushes).toHaveLength(12);
    expect(peakInflight).toBeLessThanOrEqual(4);
    expect(peakInflight).toBeGreaterThanOrEqual(2);

    // Part B: 20 simultaneous anomaly_critical events must respect concurrency cap (<= 4)
    // AND coalesce excess alerts into a bounded summary instead of firing 20 pushes!
    peakInflight = 0;
    for (let i = 1; i <= 20; i += 1) {
      hub.eventBus.emitDurable({
        seq: 0,
        eventId: `anom_burst_${i}`,
        sessionId: `sess_anom_${i}`,
        turnIndex: 0,
        generation: 1,
        kind: "anomaly_detected",
        payload: {
          anomalyId: `anom_${i}`,
          kind: "TOOL_ERROR_LOOP",
          severity: "critical",
          title: `Critical Loop #${i}`,
          summary: `Loop detected on session ${i}`,
        },
        createdAt: now + 100 + i,
      });
    }
    await hub.flushMobilePush();

    const anomalyPushes = delivered.filter((d) => d.event === "anomaly_critical");
    expect(peakInflight).toBeLessThanOrEqual(4);
    // 5 individual pushes in the burst window + 1 coalesced summary covering the remaining 15
    expect(anomalyPushes).toHaveLength(6);
    expect(anomalyPushes[5]?.title).toContain("15 additional anomalies");
    expect(anomalyPushes[5]?.body).toContain("Coalesced 15 critical anomaly alerts");
  });

  it("3. createProxyAwarePushFetch cleanly rejects on HTTP CONNECT 200 + immediate RST/FIN and mid-handshake AbortSignal with 0 uncaught TLSSocket errors", async () => {
    const startMockConnectProxy = async (mode: "rst" | "fin" | "hang") => {
      const server = net.createServer((socket) => {
        socket.on("error", () => {});
        let buf = "";
        let responded = false;
        socket.on("data", (chunk) => {
          if (responded) return;
          buf += chunk.toString("latin1");
          if (buf.includes("\r\n\r\n")) {
            responded = true;
            socket.write("HTTP/1.1 200 Connection Established\r\n\r\n", () => {
              if (mode === "rst") {
                socket.resetAndDestroy();
              } else if (mode === "fin") {
                socket.end();
              }
              // mode === "hang": leave tunnel open and never answer TLS ClientHello
            });
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      return `http://127.0.0.1:${port}`;
    };

    const uncaughtErrors: Error[] = [];
    const onUncaught = (err: Error) => uncaughtErrors.push(err);
    process.on("uncaughtException", onUncaught);
    cleanups.push(() => {
      process.removeListener("uncaughtException", onUncaught);
    });

    // 3a. Immediate TCP RST & FIN right after HTTP 200 (20 concurrent HTTPS requests each)
    for (const mode of ["rst", "fin"] as const) {
      const proxyUrl = await startMockConnectProxy(mode);
      const proxyFetch = createProxyAwarePushFetch(proxyUrl);

      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, idx) =>
          proxyFetch(`https://bark.example.test/push?i=${idx}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "Alert", body: `msg-${idx}` }),
          }),
        ),
      );
      expect(results).toHaveLength(20);
      for (const res of results) {
        expect(res.status).toBe("rejected");
        if (res.status === "rejected") {
          expect(res.reason).toBeInstanceOf(Error);
        }
      }
    }

    // 3b. Hanging TLS handshake aborted mid-handshake via AbortSignal
    const hangProxyUrl = await startMockConnectProxy("hang");
    const hangFetch = createProxyAwarePushFetch(hangProxyUrl);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);

    await expect(
      hangFetch("https://bark.example.test/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Abort Test" }),
        signal: ac.signal,
      }),
    ).rejects.toThrow("PROXY_REQUEST_ABORTED");

    // Let any pending I/O or nextTick callbacks run and assert ZERO uncaught exceptions
    await new Promise((r) => setTimeout(r, 60));
    expect(uncaughtErrors).toEqual([]);
  });

  it("4. Node reconnect retiring missing run (node_reconcile_missing -> interrupted_unknown) immediately dispatches idempotent terminal federation callback unless async continuation is pending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-reconcile-cb-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Start local HTTP receiver simulating Caller Hub's federation callback endpoint
    const receivedCallbacks: Array<{
      path: string;
      auth: string;
      body: Record<string, unknown>;
    }> = [];
    const callbackServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        receivedCallbacks.push({
          path: req.url ?? "",
          auth: String(req.headers.authorization ?? ""),
          body,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => callbackServer.listen(0, "127.0.0.1", resolve));
    const cbPort = (callbackServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => callbackServer.close(() => resolve())));

    const apiToken = "nous_test_reconcile_cb_token";
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      apiToken,
      outboxPollMs: 25,
      anomalyScanIntervalMs: 0,
      federationLivenessIntervalMs: 0,
    });
    cleanups.push(() => hub.stop());
    const started = await hub.start();

    // 1. Connect real Ed25519 node over /ws/node
    const nodeKeys = generateEd25519KeyPair();
    const nodeId = "node-fed-worker";
    const conn1 = await connectSignedNode({
      wsUrl: started.localWsNodeUrl,
      nodeId,
      keys: nodeKeys,
      activeRuns: [],
    });

    const bot = hub.orchestrator.createBot({
      id: "bot-fed",
      name: "FedWorker",
      defaultNodeId: nodeId,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    // 2. Session A: active federated turn with completionCallback & NO pending continuation
    const sessA = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Federated Task A",
      source: "federation",
    });
    const cbTokenA = "extcb_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const cbA = hub.orchestrator.registerSessionCompletionCallback({
      sessionId: sessA.id,
      url: `http://127.0.0.1:${cbPort}/callback/a`,
      token: cbTokenA,
    });
    const turnA = hub.orchestrator.submitTurn({
      callerId: "federation:caller:sess_caller_a",
      requestId: "req_fed_a",
      sessionId: sessA.id,
      cwd: dir,
      userPrompt: "Execute long federated task A",
    });

    // 3. Session B: active federated turn with completionCallback AND an unfired pending one-shot wakeup
    const sessB = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Federated Task B (Has Continuation)",
      source: "federation",
    });
    const cbTokenB = "extcb_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const cbB = hub.orchestrator.registerSessionCompletionCallback({
      sessionId: sessB.id,
      url: `http://127.0.0.1:${cbPort}/callback/b`,
      token: cbTokenB,
    });
    const turnB = hub.orchestrator.submitTurn({
      callerId: "federation:caller:sess_caller_b",
      requestId: "req_fed_b",
      sessionId: sessB.id,
      cwd: dir,
      userPrompt: "Execute federated task B with scheduled continuation",
    });
    hub.orchestrator.createCronJob({
      name: "sess-b-deferred-followup",
      scheduleMode: "once",
      runAt: Date.now() + 60_000,
      kind: "turn",
      sessionId: sessB.id,
      prompt: "Follow up on async pipeline",
      enabled: true,
    });

    // Wait for OutboxWorker to dispatch both turns to the connected node so both jobs are genuinely `running`
    await waitFor(() => {
      const jobA = hub.coreDb.db
        .prepare("SELECT state FROM jobs WHERE run_id = ?")
        .get(turnA.runId) as { state?: string } | undefined;
      const jobB = hub.coreDb.db
        .prepare("SELECT state FROM jobs WHERE run_id = ?")
        .get(turnB.runId) as { state?: string } | undefined;
      return jobA?.state === "running" && jobB?.state === "running";
    }, 3_000);
    await hub.outbox.waitForIdle(1_500);
    expect(receivedCallbacks).toHaveLength(0);

    // 4. Drop node connection and reconnect with activeRuns: [] -> triggers node_reconcile_missing!
    conn1.ws.terminate();
    await new Promise((r) => setTimeout(r, 40));

    const conn2 = await connectSignedNode({
      wsUrl: started.localWsNodeUrl,
      nodeId,
      keys: nodeKeys,
      activeRuns: [],
    });

    // Both sessions were retired to interrupted_unknown via node_reconcile_missing
    expect(hub.orchestrator.getSession(sessA.id)?.status).toBe("interrupted_unknown");
    expect(hub.orchestrator.getSession(sessB.id)?.status).toBe("interrupted_unknown");

    // Wait for immediate terminal callback for Session A (far faster than 10-minute liveness sweep!)
    await waitFor(() => receivedCallbacks.length >= 1, 3_000);
    await hub.outbox.waitForIdle(1_500);

    expect(receivedCallbacks).toHaveLength(1);
    expect(receivedCallbacks[0]!.path).toBe("/callback/a");
    expect(receivedCallbacks[0]!.auth).toBe(`Bearer ${cbTokenA}`);
    expect(receivedCallbacks[0]!.body.status).toBe("failed");
    expect(String(receivedCallbacks[0]!.body.summary)).toContain("interrupted_unknown");
    expect(String(receivedCallbacks[0]!.body.summary)).toContain("node_reconcile_missing");

    // Verify terminal_sent_at is set and callback_token is wiped on Session A
    const cbARec = hub.orchestrator.getSessionCompletionCallback(cbA.id);
    expect(cbARec?.terminalSentAt).not.toBeNull();
    expect(cbARec?.callbackToken).toBe("");

    // Verify Session B (which has a pending async continuation) was NOT prematurely failed
    const cbBRec = hub.orchestrator.getSessionCompletionCallback(cbB.id);
    expect(cbBRec?.terminalSentAt).toBeNull();
    expect(cbBRec?.callbackToken).toBe(cbTokenB);

    // 5. Reconnect node again with activeRuns: [] -> idempotency preserved (0 duplicate callbacks!)
    conn2.ws.terminate();
    await new Promise((r) => setTimeout(r, 40));
    await connectSignedNode({
      wsUrl: started.localWsNodeUrl,
      nodeId,
      keys: nodeKeys,
      activeRuns: [],
    });
    await hub.outbox.waitForIdle(1_500);
    expect(receivedCallbacks).toHaveLength(1);
  });
});
