import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import { CONTROL_OUTBOX_MAX_ATTEMPTS, OUTBOX_MAX_BACKOFF_MS } from "@nous/core-engine";
import type { OutboundResponse } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer, NodeNotConnectedError } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface MockRpcCall {
  method: string;
  params: Record<string, unknown>;
}

describe("PR #19 (v0.7.1) Hub backend hardening (BE-P0-1/3/4/5, BE-P1-1/2/4/5, P2)", () => {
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

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    keyPair?: { publicKeyPem: string; privateKeyPem: string };
    activeRuns?: Array<{ runId: string; sessionId: string; generation: number; lastEventSeq: number }>;
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }): Promise<{
    ws: WebSocket;
    calls: MockRpcCall[];
    notifications: MockRpcCall[];
    keyPair: { publicKeyPem: string; privateKeyPem: string };
    close: () => Promise<void>;
  }> {
    const keyPair = opts.keyPair ?? generateEd25519KeyPair();
    const calls: MockRpcCall[] = [];
    const notifications: MockRpcCall[] = [];
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)), 5000);
      ws.on("message", async (raw) => {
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
                },
                allowedRoots: opts.allowedRoots,
                activeRuns: opts.activeRuns ?? [],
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
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const result = opts.onRpc ? await opts.onRpc(msg.method, params) : { ok: true };
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          }
          return;
        }
        if (msg.method && msg.id === undefined) {
          notifications.push({ method: msg.method, params: msg.params ?? {} });
        }
      });
      ws.on("error", reject);
    });

    const close = () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once("close", () => resolve());
        ws.close();
      });

    return { ws, calls, notifications, keyPair, close };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: Record<string, unknown> }> {
    const token = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `mcp-${name}-${Date.now()}`,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    const text = body.result.content[0]?.text ?? "";
    let data: Record<string, unknown> | undefined;
    if (!body.result.isError) {
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // non-JSON text
      }
    }
    return { isError: Boolean(body.result.isError), text, data };
  }

  it("[BE-P0-1] preserves unconsumed child reports on ROOT_TOKEN_BUDGET_EXCEEDED without recursion, records error + IM alert, validates bot tokenBudgetPerRoot, and drains reports after new-root rotation", async () => {
    const dir = makeDir("nous-pr19-budget");
    const sentMessages: OutboundResponse[] = [];
    const mockChannel: ChannelAdapter = {
      id: "mock-im",
      capabilities: {
        streamingEdit: false,
        richCards: false,
        interactiveButtons: false,
        threads: true,
        attachments: false,
        recall: false,
        maxMessageBytes: 4000,
      },
      start: async () => undefined,
      stop: async () => undefined,
      send: async (resp) => {
        sentMessages.push(resp);
        return { externalMessageId: `msg_${sentMessages.length}` };
      },
    };

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 20,
    });
    hub.registerChannel(mockChannel);
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-b1",
      name: "Budget Node",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-b1",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });

    // POST /api/v1/bots rejects negative tokenBudgetPerRoot with HTTP 400
    const badCreate = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "bad-budget-bot",
        defaultNodeId: "node-b1",
        defaultProvider: "mock-acp",
        defaultModel: "mock-v1",
        homeDir: dir,
        tokenBudgetPerRoot: -1,
      }),
    });
    expect(badCreate.status).toBe(400);

    // POST /api/v1/bots accepts 0 (unlimited) and PATCH validates negative vs positive
    const unlimitedCreate = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "coord-budget",
        defaultNodeId: "node-b1",
        defaultProvider: "mock-acp",
        defaultModel: "mock-v1",
        homeDir: dir,
        tokenBudgetPerRoot: 0,
      }),
    });
    expect(unlimitedCreate.status).toBe(201);
    const { bot: coordBot } = (await unlimitedCreate.json()) as {
      bot: { id: string; tokenBudgetPerRoot: number };
    };
    expect(coordBot.tokenBudgetPerRoot).toBe(0);

    const badPatch = await fetch(`${info.baseUrl}/api/v1/bots/${coordBot.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ tokenBudgetPerRoot: -50 }),
    });
    expect(badPatch.status).toBe(400);

    const tightPatch = await fetch(`${info.baseUrl}/api/v1/bots/${coordBot.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ tokenBudgetPerRoot: 100 }),
    });
    expect(tightPatch.status).toBe(200);

    const workerBot = hub.orchestrator.createBot({
      name: "worker-budget",
      defaultNodeId: "node-b1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
      tokenBudgetPerRoot: 10_000_000,
    });

    const parentSess = hub.orchestrator.createSession({ botId: coordBot.id });
    hub.orchestrator.upsertChannelBinding("mock-im", "chat-budget", parentSess.id, {
      conversationKey: "chat-budget",
    });
    const childSess = hub.orchestrator.createSession({
      botId: workerBot.id,
      parentSessionId: parentSess.id,
    });

    // Start child run (delegated turn so completion wakes parent)
    const childTurn = hub.orchestrator.submitTurn({
      callerId: `delegate:${parentSess.id}`,
      requestId: "req-child-1",
      sessionId: childSess.id,
      cwd: dir,
      userPrompt: "Do delegated work",
    });

    // Exhaust root tree token budget on parent before child finishes
    hub.coreDb.db
      .prepare("UPDATE sessions SET total_input_tokens = 150, total_output_tokens = 50 WHERE id = ?")
      .run(parentSess.id);

    // Child finishes -> wakeup fails with ROOT_TOKEN_BUDGET_EXCEEDED:
    // MUST NOT recurse, MUST preserve pending_child_reports unconsumed, MUST record visible error + IM notice!
    hub.orchestrator.ingestTurnEvent({
      sessionId: childSess.id,
      runId: childTurn.runId,
      generation: childTurn.generation,
      event: { type: "done", finalText: "CRITICAL_CHILD_RESULT_DO_NOT_LOSE" },
    });

    await hub.outbox.drainLane("channel");

    const stillPending = hub.orchestrator.peekPendingChildReports(parentSess.id, { readyOnly: true });
    expect(stillPending).toHaveLength(1);
    expect(stillPending[0]?.summaryText).toContain("CRITICAL_CHILD_RESULT_DO_NOT_LOSE");

    const parentErrors = hub.orchestrator
      .listSessionEvents(parentSess.id, { tail: 20 })
      .filter((e) => e.kind === "error");
    expect(parentErrors).toHaveLength(1);
    expect(parentErrors[0]?.payload).toMatchObject({
      source: "child_wakeup",
      code: "ROOT_TOKEN_BUDGET_EXCEEDED",
    });
    expect(sentMessages.some((m) => m.markdown.includes("ROOT_TOKEN_BUDGET_EXCEEDED") || m.markdown.includes("budget"))).toBe(true);

    // Normal REST turn without allowNewRootOnBudgetExceeded is rejected (400 ROOT_TOKEN_BUDGET_EXCEEDED)
    const blockedTurnRes = await fetch(`${info.baseUrl}/api/v1/sessions/${parentSess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Blocked turn", cwd: dir }),
    });
    expect(blockedTurnRes.status).toBe(400);
    expect(((await blockedTurnRes.json()) as { error: string }).error).toBe("ROOT_TOKEN_BUDGET_EXCEEDED");

    // Explicit allowNewRootOnBudgetExceeded: true rotates into a fresh root and migrates unconsumed reports!
    const rotatedTurnRes = await fetch(`${info.baseUrl}/api/v1/sessions/${parentSess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        userPrompt: "Continue in fresh root",
        cwd: dir,
        allowNewRootOnBudgetExceeded: true,
      }),
    });
    expect(rotatedTurnRes.status).toBe(202);
    const rotatedReceipt = (await rotatedTurnRes.json()) as {
      sessionId: string;
      rolledOverFrom?: string;
      newRootSessionId?: string;
      runId: string;
      generation: number;
    };
    expect(rotatedReceipt.rolledOverFrom).toBe(parentSess.id);
    expect(rotatedReceipt.newRootSessionId).toBe(rotatedReceipt.sessionId);
    expect(rotatedReceipt.sessionId).not.toBe(parentSess.id);

    // Migrated pending child report is waiting on the new root
    const migratedPending = hub.orchestrator.peekPendingChildReports(rotatedReceipt.sessionId, { readyOnly: true });
    expect(migratedPending).toHaveLength(1);

    // Completing the turn on the fresh root automatically wakes it with the preserved child report and marks it consumed!
    hub.orchestrator.ingestTurnEvent({
      sessionId: rotatedReceipt.sessionId,
      runId: rotatedReceipt.runId,
      generation: rotatedReceipt.generation,
      event: { type: "done", finalText: "Fresh root ready" },
    });

    expect(hub.orchestrator.getSession(rotatedReceipt.sessionId)?.status).toBe("running");
    expect(hub.orchestrator.peekPendingChildReports(rotatedReceipt.sessionId, { readyOnly: true })).toHaveLength(0);
    const wakeupEvts = hub.orchestrator
      .listSessionEvents(rotatedReceipt.sessionId, { tail: 20 })
      .filter((e) => e.kind === "child_report");
    expect(wakeupEvts).toHaveLength(1);
    expect(String((wakeupEvts[0]?.payload as { text?: string }).text)).toContain("CRITICAL_CHILD_RESULT_DO_NOT_LOSE");
  });

  it("[BE-P0-3] wakes worktree-bound coordinator on both normal checkpoint completion and permanent checkpoint_failed_unlocked", async () => {
    const dir = makeDir("nous-pr19-checkpoint-wake");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000, // manual deterministic drain
      outboxBaseRetryDelayMs: 1,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    let failCheckpoint = false;
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-cp",
      allowedRoots: [dir],
      onRpc: async (method) => {
        if (method === "worktree.checkpoint") {
          if (failCheckpoint) {
            throw new Error("Simulated persistent git checkpoint failure");
          }
          return {
            refName: "refs/agentos/checkpoints/sess/turn-1",
            commitOid: "abc1234567890",
            filesChanged: 1,
          };
        }
        return { accepted: true };
      },
    });

    const coordBot = hub.orchestrator.createBot({
      name: "wt-coord",
      defaultNodeId: "node-cp",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const workerBot = hub.orchestrator.createBot({
      name: "wt-worker",
      defaultNodeId: "node-cp",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });

    // Case A: normal checkpoint completion wakes queued child report
    const coordA = hub.orchestrator.createSession({
      botId: coordBot.id,
      worktreeId: "wt_coord_a",
      worktreePath: dir,
    });
    const childA = hub.orchestrator.createSession({ botId: workerBot.id, parentSessionId: coordA.id });
    const coordATurn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "cp-a-coord",
      sessionId: coordA.id,
      cwd: dir,
      userPrompt: "Delegate and finish",
    });
    const childATurn = hub.orchestrator.submitTurn({
      callerId: `delegate:${coordA.id}`,
      requestId: "cp-a-child",
      sessionId: childA.id,
      cwd: dir,
      userPrompt: "Worker A task",
    });

    // Coordinator finishes with worktreePath -> enters `checkpointing`
    hub.orchestrator.ingestTurnEvent({
      sessionId: coordA.id,
      runId: coordATurn.runId,
      generation: coordATurn.generation,
      worktreePath: dir,
      event: { type: "done", finalText: "Dispatched child A" },
    });
    expect(hub.orchestrator.getSession(coordA.id)?.status).toBe("checkpointing");

    // Child finishes while coordinator is `checkpointing` -> queued, NOT lost
    hub.orchestrator.ingestTurnEvent({
      sessionId: childA.id,
      runId: childATurn.runId,
      generation: childATurn.generation,
      event: { type: "done", finalText: "CHILD_A_REPORT_AFTER_CHECKPOINT" },
    });
    expect(hub.orchestrator.getSession(coordA.id)?.status).toBe("checkpointing");
    expect(hub.orchestrator.peekPendingChildReports(coordA.id, { readyOnly: true })).toHaveLength(1);

    // Drain checkpoint lane -> emits `checkpoint` -> wakes coordA automatically!
    await hub.outbox.drainLane("checkpoint");
    expect(hub.orchestrator.getSession(coordA.id)?.status).toBe("running");
    expect(hub.orchestrator.peekPendingChildReports(coordA.id, { readyOnly: true })).toHaveLength(0);
    const childReportA = hub.orchestrator
      .listSessionEvents(coordA.id, { tail: 20 })
      .find((e) => e.kind === "child_report");
    expect(String((childReportA?.payload as { text?: string })?.text)).toContain("CHILD_A_REPORT_AFTER_CHECKPOINT");

    // Case B: permanent checkpoint failure unlocks checkpointing -> wakes queued child report via job_state/onCheckpointUnlocked
    failCheckpoint = true;
    const coordB = hub.orchestrator.createSession({
      botId: coordBot.id,
      worktreeId: "wt_coord_b",
      worktreePath: dir,
    });
    const childB = hub.orchestrator.createSession({ botId: workerBot.id, parentSessionId: coordB.id });
    const coordBTurn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "cp-b-coord",
      sessionId: coordB.id,
      cwd: dir,
      userPrompt: "Delegate B",
    });
    const childBTurn = hub.orchestrator.submitTurn({
      callerId: `delegate:${coordB.id}`,
      requestId: "cp-b-child",
      sessionId: childB.id,
      cwd: dir,
      userPrompt: "Worker B task",
    });

    hub.orchestrator.ingestTurnEvent({
      sessionId: coordB.id,
      runId: coordBTurn.runId,
      generation: coordBTurn.generation,
      worktreePath: dir,
      event: { type: "done", finalText: "Dispatched child B" },
    });
    expect(hub.orchestrator.getSession(coordB.id)?.status).toBe("checkpointing");

    hub.orchestrator.ingestTurnEvent({
      sessionId: childB.id,
      runId: childBTurn.runId,
      generation: childBTurn.generation,
      event: { type: "done", finalText: "CHILD_B_REPORT_AFTER_FAILED_CHECKPOINT" },
    });

    // Exhaust retries (5 attempts) until git.checkpoint dead-letters & unlocks coordB
    for (let i = 0; i < 6; i++) {
      hub.coreDb.db
        .prepare("UPDATE outbox_effects SET next_retry_at = 0 WHERE session_id = ? AND lane = 'checkpoint'")
        .run(coordB.id);
      await hub.outbox.drainLane("checkpoint");
      if (hub.orchestrator.getSession(coordB.id)?.status === "running") break;
    }
    expect(hub.orchestrator.getSession(coordB.id)?.status).toBe("running");
    expect(hub.orchestrator.peekPendingChildReports(coordB.id, { readyOnly: true })).toHaveLength(0);
    const childReportB = hub.orchestrator
      .listSessionEvents(coordB.id, { tail: 20 })
      .find((e) => e.kind === "child_report");
    expect(String((childReportB?.payload as { text?: string })?.text)).toContain(
      "CHILD_B_REPORT_AFTER_FAILED_CHECKPOINT",
    );
  });

  it("[BE-P0-4 & P2] serves artifacts with nosniff + sandbox CSP, raster-only inline, forced octet-stream attachment for SVG/HTML/JS/PDF, sanitized filenames, and 413 upload limit", async () => {
    const dir = makeDir("nous-pr19-artifacts");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      maxArtifactUploadBytes: 1024, // small cap for fast streaming-body 413 verification
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const authHeader = { authorization: `Bearer ${hub.apiToken}` };

    const upload = async (mime: string, data: string | Uint8Array) => {
      const res = await fetch(`${info.baseUrl}/api/v1/artifacts`, {
        method: "POST",
        headers: { ...authHeader, "content-type": mime },
        body: data,
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { artifact: { id: string }; token: string; downloadUrl: string };
    };

    // Safe raster whitelist -> inline + exact raster Content-Type + nosniff + sandbox CSP
    for (const safeMime of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
      const up = await upload(safeMime, new Uint8Array([1, 2, 3, 4]));
      const getRes = await fetch(up.downloadUrl);
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("content-type")).toBe(safeMime);
      expect(getRes.headers.get("content-disposition")).toBe("inline");
      expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(getRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(getRes.headers.get("accept-ranges")).toBe("bytes");

      // `?download=1` forces attachment even on inline-safe media
      const dlRes = await fetch(`${up.downloadUrl}&download=1&filename=forced.png`);
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("content-disposition")).toBe('attachment; filename="forced.png"');
    }

    // Safe video whitelist -> inline + Accept-Ranges + RFC 9110 206 Partial Content + 416 + HEAD + ?download=1
    const sampleVideoBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    for (const safeVideoMime of ["video/mp4", "video/webm", "video/quicktime"]) {
      const up = await upload(safeVideoMime, sampleVideoBytes);

      // Full 200 inline response
      const fullRes = await fetch(up.downloadUrl);
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("content-type")).toBe(safeVideoMime);
      expect(fullRes.headers.get("content-disposition")).toBe("inline");
      expect(fullRes.headers.get("accept-ranges")).toBe("bytes");
      expect(fullRes.headers.get("content-length")).toBe("16");
      expect(fullRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(fullRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

      // HEAD metadata probe
      const headRes = await fetch(up.downloadUrl, { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-type")).toBe(safeVideoMime);
      expect(headRes.headers.get("accept-ranges")).toBe("bytes");
      expect(headRes.headers.get("content-length")).toBe("16");
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);

      // Safari/WKWebView Range: bytes=0-1 probe -> 206 Partial Content
      const probeRes = await fetch(up.downloadUrl, { headers: { range: "bytes=0-1" } });
      expect(probeRes.status).toBe(206);
      expect(probeRes.headers.get("content-type")).toBe(safeVideoMime);
      expect(probeRes.headers.get("content-disposition")).toBe("inline");
      expect(probeRes.headers.get("accept-ranges")).toBe("bytes");
      expect(probeRes.headers.get("content-range")).toBe("bytes 0-1/16");
      expect(probeRes.headers.get("content-length")).toBe("2");
      expect(new Uint8Array(await probeRes.arrayBuffer())).toEqual(new Uint8Array([0, 1]));

      // Open-ended range bytes=10-
      const tailRes = await fetch(up.downloadUrl, { headers: { range: "bytes=10-" } });
      expect(tailRes.status).toBe(206);
      expect(tailRes.headers.get("content-range")).toBe("bytes 10-15/16");
      expect(tailRes.headers.get("content-length")).toBe("6");
      expect(new Uint8Array(await tailRes.arrayBuffer())).toEqual(new Uint8Array([10, 11, 12, 13, 14, 15]));

      // Suffix range bytes=-4
      const suffixRes = await fetch(up.downloadUrl, { headers: { range: "bytes=-4" } });
      expect(suffixRes.status).toBe(206);
      expect(suffixRes.headers.get("content-range")).toBe("bytes 12-15/16");
      expect(new Uint8Array(await suffixRes.arrayBuffer())).toEqual(new Uint8Array([12, 13, 14, 15]));

      // Out-of-bounds range -> 416 Range Not Satisfiable
      const oobRes = await fetch(up.downloadUrl, { headers: { range: "bytes=99-120" } });
      expect(oobRes.status).toBe(416);
      expect(oobRes.headers.get("content-range")).toBe("bytes */16");

      // Invalid reversed range -> 416
      const invRes = await fetch(up.downloadUrl, { headers: { range: "bytes=8-3" } });
      expect(invRes.status).toBe(416);
      expect(invRes.headers.get("content-range")).toBe("bytes */16");

      // `?download=1` forces attachment download
      const dlRes = await fetch(`${up.downloadUrl}&download=1&filename=clip.mov`);
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("content-disposition")).toBe('attachment; filename="clip.mov"');
    }

    // Active/dangerous/non-raster MIME types -> forced application/octet-stream + attachment + nosniff + sandbox CSP
    for (const dangerMime of [
      "image/svg+xml",
      "text/html; charset=utf-8",
      "application/javascript",
      "application/pdf",
    ]) {
      const up = await upload(dangerMime, "<svg onload=alert(1)></svg>");
      const injectedUrl = `${up.downloadUrl}&filename=${encodeURIComponent('evil"\r\nX-Pwn: yes.svg')}`;
      const getRes = await fetch(injectedUrl);
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("content-type")).toBe("application/octet-stream");
      expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(getRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      const disp = getRes.headers.get("content-disposition") ?? "";
      expect(disp).toMatch(/^attachment; filename="[^"\r\n]+"$/);
      expect(disp).not.toContain("\r");
      expect(disp).not.toContain("\n");
      expect(getRes.headers.get("x-pwn")).toBeNull();
    }

    // Upload exceeding limit returns HTTP 413
    const tooBigRes = await fetch(`${info.baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { ...authHeader, "content-type": "application/octet-stream" },
      body: new Uint8Array(2048),
    });
    expect(tooBigRes.status).toBe(413);
    expect(((await tooBigRes.json()) as { error: string }).error).toBe("PAYLOAD_TOO_LARGE");

    // Default Hub enforces 50 MiB limit via Content-Length fast-reject (413)
    const hubDefault = new HubServer({
      dbPath: join(dir, "hub-50m.sqlite"),
      knowledgeDir: join(dir, "knowledge-50m"),
      port: 0,
    });
    cleanups.push(() => hubDefault.stop());
    await hubDefault.start();
    const over50MiBReq = new Request("http://127.0.0.1/api/v1/artifacts", {
      method: "POST",
      headers: {
        authorization: `Bearer ${hubDefault.apiToken}`,
        "content-type": "application/octet-stream",
        "content-length": String(50 * 1024 * 1024 + 1),
      },
    });
    const over50MiBRes = await hubDefault.app.request(over50MiBReq);
    expect(over50MiBRes.status).toBe(413);

    // Client-aborted streaming upload returns 408 cleanly without unhandled 500 error log noise
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const abortCtrl = new AbortController();
      const abortedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          abortCtrl.abort();
          const abortErr = new Error("Premature close");
          (abortErr as Error & { code?: string }).code = "ERR_STREAM_PREMATURE_CLOSE";
          controller.error(abortErr);
        },
      });
      const abortedReq = new Request("http://127.0.0.1/api/v1/artifacts", {
        method: "POST",
        headers: {
          authorization: `Bearer ${hubDefault.apiToken}`,
          "content-type": "video/quicktime",
        },
        body: abortedStream,
        signal: abortCtrl.signal,
        duplex: "half",
      });
      const abortedRes = await hubDefault.app.request(abortedReq);
      expect(abortedRes.status).toBe(408);
      expect(((await abortedRes.json()) as { error: string }).error).toBe("UPLOAD_ABORTED");
      expect(consoleErrSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrSpy.mockRestore();
    }
  });

  it("[BE-P0-5] enforces cross-session scope on nous_session_status and strict L0 isolation on knowledge & workstream MCP tools", async () => {
    const dir = makeDir("nous-pr19-l0-iso");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-iso",
      name: "Iso Node",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-iso",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });

    const botA = hub.orchestrator.createBot({
      name: "bot-a",
      defaultNodeId: "node-iso",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const botB = hub.orchestrator.createBot({
      name: "bot-b",
      defaultNodeId: "node-iso",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const botL0 = hub.orchestrator.createBot({
      name: "bot-l0",
      defaultNodeId: "node-iso",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L0",
      homeDir: dir,
    });

    const wsA = hub.orchestrator.createWorkstream({
      title: "Workstream Alpha",
      briefMd: "Alpha secret roadmap",
    });
    const wsB = hub.orchestrator.createWorkstream({
      title: "Workstream Beta",
      briefMd: "Beta confidential budget",
    });
    hub.orchestrator.upsertWorkstreamDoc(wsA.id, "alpha-prd", {
      title: "Alpha PRD",
      contentMd: "Alpha PRD content",
    });
    hub.orchestrator.upsertWorkstreamDoc(wsB.id, "beta-prd", {
      title: "Beta PRD",
      contentMd: "Beta top-secret PRD content",
    });

    const sessA = hub.orchestrator.createSession({ botId: botA.id, workstreamId: wsA.id });
    const sessB = hub.orchestrator.createSession({ botId: botB.id, workstreamId: wsB.id });
    const sessL0BoundA = hub.orchestrator.createSession({ botId: botL0.id, workstreamId: wsA.id });
    const sessL0Unbound = hub.orchestrator.createSession({ botId: botL0.id });
    const sessGuestL0 = hub.orchestrator.createSession({ botId: botA.id }); // L1 bot downgraded to L0 turn
    hub.orchestrator.submitTurn({
      callerId: "channel:guest",
      requestId: "guest-l0-turn",
      sessionId: sessGuestL0.id,
      cwd: dir,
      userPrompt: "Guest question",
      permissionLevel: "L0",
    });

    // Seed FTS history in wsA and wsB
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "seed-a",
      sessionId: sessA.id,
      cwd: dir,
      userPrompt: "SHARED_SEARCH_MARKER in alpha",
    });
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "seed-b",
      sessionId: sessB.id,
      cwd: dir,
      userPrompt: "SHARED_SEARCH_MARKER in beta",
    });

    // 1. nous_session_status(sessionId) rejects cross-tree & cross-workstream lookups even for L1 callers
    const crossStatus = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_session_status", {
      sessionId: sessB.id,
    });
    expect(crossStatus.isError).toBe(true);
    expect(crossStatus.text).toContain("FORBIDDEN_SESSION_SCOPE");

    // Same workstream lookup is permitted
    const sameWsStatus = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_session_status", {
      sessionId: sessL0BoundA.id,
    });
    expect(sameWsStatus.isError).toBe(false);
    expect((sameWsStatus.data as { found: boolean }).found).toBe(true);

    // 2. L0 blocks nous_knowledge_search(scope="all"), cross-bot, cross-workstream, and unbound workstream
    const l0All = await callMcpTool(info.baseUrl, hub, sessL0BoundA.id, "nous_knowledge_search", {
      query: "SHARED_SEARCH_MARKER",
      scope: "all",
    });
    expect(l0All.isError).toBe(true);
    expect(l0All.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const l0CrossBot = await callMcpTool(info.baseUrl, hub, sessL0BoundA.id, "nous_knowledge_search", {
      query: "SHARED_SEARCH_MARKER",
      scope: "bot",
      botId: botB.id,
    });
    expect(l0CrossBot.isError).toBe(true);
    expect(l0CrossBot.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const l0CrossWs = await callMcpTool(info.baseUrl, hub, sessL0BoundA.id, "nous_knowledge_search", {
      query: "SHARED_SEARCH_MARKER",
      scope: "workstream",
      workstreamId: wsB.id,
    });
    expect(l0CrossWs.isError).toBe(true);
    expect(l0CrossWs.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const l0UnboundWsSearch = await callMcpTool(info.baseUrl, hub, sessL0Unbound.id, "nous_knowledge_search", {
      query: "SHARED_SEARCH_MARKER",
      scope: "workstream",
    });
    expect(l0UnboundWsSearch.isError).toBe(true);
    expect(l0UnboundWsSearch.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // Bound L0 CAN search its OWN workstream wsA and sees ONLY wsA hits
    const l0OwnWsSearch = await callMcpTool(info.baseUrl, hub, sessL0BoundA.id, "nous_knowledge_search", {
      query: "SHARED_SEARCH_MARKER",
      scope: "workstream",
    });
    expect(l0OwnWsSearch.isError).toBe(false);
    const ownHits = (l0OwnWsSearch.data as { hits: Array<{ sessionId: string }> }).hits;
    expect(ownHits.map((h) => h.sessionId)).toEqual([sessA.id]);

    // 3. L0 blocks global nous_workstream_search (both L0 bot and downgraded non-owner guest L0 turn!)
    for (const sid of [sessL0BoundA.id, sessL0Unbound.id, sessGuestL0.id]) {
      const wsSearch = await callMcpTool(info.baseUrl, hub, sid, "nous_workstream_search", {
        query: "Beta",
      });
      expect(wsSearch.isError).toBe(true);
      expect(wsSearch.text).toContain("FORBIDDEN_BY_L0_POLICY");
    }

    // 4. L0 restricts nous_workstream_get & nous_workstream_read_doc strictly to caller's bound workstream
    const l0GetOther = await callMcpTool(info.baseUrl, hub, sessL0BoundA.id, "nous_workstream_get", {
      workstreamId: wsB.id,
    });
    expect(l0GetOther.isError).toBe(true);
    expect(l0GetOther.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const l0DocOther = await callMcpTool(info.baseUrl, hub, sessL0BoundA.id, "nous_workstream_read_doc", {
      workstreamId: wsB.id,
      slug: "beta-prd",
    });
    expect(l0DocOther.isError).toBe(true);
    expect(l0DocOther.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const l0UnboundGet = await callMcpTool(info.baseUrl, hub, sessGuestL0.id, "nous_workstream_get", {
      workstreamId: wsA.id,
    });
    expect(l0UnboundGet.isError).toBe(true);
    expect(l0UnboundGet.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const l0UnboundDoc = await callMcpTool(info.baseUrl, hub, sessGuestL0.id, "nous_workstream_read_doc", {
      workstreamId: wsA.id,
      slug: "alpha-prd",
    });
    expect(l0UnboundDoc.isError).toBe(true);
    expect(l0UnboundDoc.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // Bound L0 CAN read its OWN bound workstream & doc
    const l0OwnGet = await callMcpTool(info.baseUrl, hub, sessL0BoundA.id, "nous_workstream_get", {});
    expect(l0OwnGet.isError).toBe(false);
    expect((l0OwnGet.data as { workstream: { id: string } }).workstream.id).toBe(wsA.id);

    const l0OwnDoc = await callMcpTool(info.baseUrl, hub, sessL0BoundA.id, "nous_workstream_read_doc", {
      slug: "alpha-prd",
    });
    expect(l0OwnDoc.isError).toBe(false);
    expect((l0OwnDoc.data as { doc: { contentMd: string } }).doc.contentMd).toContain("Alpha PRD content");
  });

  it("[BE-P1-1] wires affectedBatchParents on cancel/delete/deleteBot/reconcile, coalesces post-flush wait_all_or_error siblings, pre-validates batches atomically, and rolls back created worktrees on partial failure", async () => {
    const dir = makeDir("nous-pr19-batch");
    const repoPath = join(dir, "repo");
    mkdirSync(repoPath, { recursive: true });

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const createdWts: string[] = [];
    const removedWts: string[] = [];
    let failSecondCreate = false;

    const nodeConn = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-batch",
      allowedRoots: [dir],
      onRpc: async (method, params) => {
        if (method === "worktree.create") {
          const wtPath = String(params.worktreePath);
          if (failSecondCreate && createdWts.length >= 1) {
            throw new Error("Simulated git worktree add failure on task #2");
          }
          createdWts.push(wtPath);
          return {
            worktreePath: wtPath,
            branch: String(params.branch),
            headOid: "deadbeef",
            cowStrategy: "none",
            copiedIncludes: [],
          };
        }
        if (method === "worktree.remove") {
          removedWts.push(String(params.worktreePath));
          return { removed: true };
        }
        return { accepted: true };
      },
    });

    const project = hub.orchestrator.createProject({
      name: "batch-proj",
      nodeId: "node-batch",
      repoPath,
      defaultBranch: "main",
    });
    const leadBot = hub.orchestrator.createBot({
      name: "batch-lead",
      defaultNodeId: "node-batch",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const workerA = hub.orchestrator.createBot({
      name: "batch-wa",
      defaultNodeId: "node-batch",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const workerB = hub.orchestrator.createBot({
      name: "batch-wb",
      defaultNodeId: "node-batch",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const workerTemp = hub.orchestrator.createBot({
      name: "batch-wtemp",
      defaultNodeId: "node-batch",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });

    const leadSess = hub.orchestrator.createSession({ botId: leadBot.id });

    // 1. Atomic pre-validation: invalid git ref on task #2 blocks BEFORE task #1 creates any worktree or child session!
    const preValFail = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_delegate_batch", {
      tasks: [
        { targetBot: "batch-wa", prompt: "Valid task 1", projectId: project.id, worktreeMode: "new_worktree", branch: "feat/good" },
        { targetBot: "batch-wb", prompt: "Bad ref task 2", projectId: project.id, worktreeMode: "new_worktree", branch: "--evil-flag" },
      ],
    });
    expect(preValFail.isError).toBe(true);
    expect(createdWts).toHaveLength(0);
    expect(hub.orchestrator.listChildSessions(leadSess.id)).toHaveLength(0);

    // 2. Partial runtime failure during worktree creation rolls back task #1's worktree & child session!
    failSecondCreate = true;
    const partialCreateFail = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_delegate_batch", {
      tasks: [
        { targetBot: "batch-wa", prompt: "Task 1 wt", projectId: project.id, worktreeMode: "new_worktree", branch: "feat/one" },
        { targetBot: "batch-wb", prompt: "Task 2 fails", projectId: project.id, worktreeMode: "new_worktree", branch: "feat/two" },
      ],
    });
    failSecondCreate = false;
    expect(partialCreateFail.isError).toBe(true);
    expect(createdWts).toHaveLength(1);
    expect(removedWts).toEqual(createdWts);
    expect(hub.orchestrator.listChildSessions(leadSess.id)).toHaveLength(0);
    expect(hub.orchestrator.listWorktrees({ projectId: project.id, status: "active" })).toHaveLength(0);

    // 3. Post-flush `wait_all_or_error` sibling coalescing (3 children: A fails -> parent wakes -> B succeeds coalesced -> C succeeds wakes once with B+C)
    const batch3 = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_delegate_batch", {
      wakePolicy: "wait_all_or_error",
      tasks: [
        { targetBot: "batch-wa", prompt: "Child A" },
        { targetBot: "batch-wb", prompt: "Child B" },
        { targetBot: "batch-wa", prompt: "Child C" },
      ],
    });
    expect(batch3.isError).toBe(false);
    const b3Tasks = (batch3.data as { tasks: Array<{ childSessionId: string; runId: string }> }).tasks;
    const [tA, tB, tC] = b3Tasks as [{ childSessionId: string; runId: string }, { childSessionId: string; runId: string }, { childSessionId: string; runId: string }];

    // Child A fails -> immediate parent wakeup
    hub.orchestrator.ingestTurnEvent({
      sessionId: tA.childSessionId,
      runId: tA.runId,
      generation: 1,
      event: { type: "error", code: "TASK_ERR", message: "Child A failed", retryable: false },
    });
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("running");

    // Parent finishes its error-handling turn -> returns to idle
    const leadErrRun = hub.orchestrator.getActiveRun(leadSess.id)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: leadSess.id,
      runId: leadErrRun.runId,
      generation: leadErrRun.generation,
      event: { type: "done", finalText: "Acknowledged A failure; waiting on B & C" },
    });
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("idle");

    // Child B succeeds -> coalesced (parent stays idle!)
    hub.orchestrator.ingestTurnEvent({
      sessionId: tB.childSessionId,
      runId: tB.runId,
      generation: 1,
      event: { type: "done", finalText: "CHILD_B_SUCCESS_COALESCED" },
    });
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("idle");

    // Child C succeeds -> wakes parent ONCE with BOTH B and C!
    hub.orchestrator.ingestTurnEvent({
      sessionId: tC.childSessionId,
      runId: tC.runId,
      generation: 1,
      event: { type: "done", finalText: "CHILD_C_SUCCESS_COALESCED" },
    });
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("running");
    const lastReport = [...hub.orchestrator.listSessionEvents(leadSess.id, { tail: 20 })]
      .reverse()
      .find((e) => e.kind === "child_report");
    const reportText = String((lastReport?.payload as { text?: string })?.text);
    expect(reportText).toContain("CHILD_B_SUCCESS_COALESCED");
    expect(reportText).toContain("CHILD_C_SUCCESS_COALESCED");

    // Reset lead to idle for disruption tests
    const leadRun2 = hub.orchestrator.getActiveRun(leadSess.id)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: leadSess.id,
      runId: leadRun2.runId,
      generation: leadRun2.generation,
      event: { type: "done", finalText: "Ready" },
    });

    // 4a. Disrupt via POST /api/v1/sessions/:id/cancel -> wakes parent
    const cancelBatch = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_delegate_batch", {
      wakePolicy: "wait_all",
      tasks: [{ targetBot: "batch-wa", prompt: "Will be cancelled" }],
    });
    const cancelChildId = (cancelBatch.data as { tasks: Array<{ childSessionId: string }> }).tasks[0]!.childSessionId;
    const cancelRes = await fetch(`${info.baseUrl}/api/v1/sessions/${cancelChildId}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "owner_abort" }),
    });
    expect(cancelRes.status).toBe(200);
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("running");

    // Reset lead to idle
    const leadRun3 = hub.orchestrator.getActiveRun(leadSess.id)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: leadSess.id,
      runId: leadRun3.runId,
      generation: leadRun3.generation,
      event: { type: "done", finalText: "Ready 3" },
    });

    // 4b. Disrupt via DELETE /api/v1/sessions/:id -> wakes parent
    const delBatch = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_delegate_batch", {
      wakePolicy: "wait_all",
      tasks: [{ targetBot: "batch-wb", prompt: "Will be deleted" }],
    });
    const delChildId = (delBatch.data as { tasks: Array<{ childSessionId: string }> }).tasks[0]!.childSessionId;
    const delRes = await fetch(`${info.baseUrl}/api/v1/sessions/${delChildId}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("running");

    // Reset lead to idle
    const leadRun4 = hub.orchestrator.getActiveRun(leadSess.id)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: leadSess.id,
      runId: leadRun4.runId,
      generation: leadRun4.generation,
      event: { type: "done", finalText: "Ready 4" },
    });

    // 4c. Disrupt via DELETE /api/v1/bots/:id -> wakes parent
    const delBotBatch = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_delegate_batch", {
      wakePolicy: "wait_all",
      tasks: [{ targetBot: workerTemp.id, prompt: "Bot will be deleted" }],
    });
    expect(delBotBatch.isError).toBe(false);
    const delBotRes = await fetch(`${info.baseUrl}/api/v1/bots/${workerTemp.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delBotRes.status).toBe(200);
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("running");

    // Reset lead to idle
    const leadRun5 = hub.orchestrator.getActiveRun(leadSess.id)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: leadSess.id,
      runId: leadRun5.runId,
      generation: leadRun5.generation,
      event: { type: "done", finalText: "Ready 5" },
    });

    // 4d. Disrupt via node reconnect reconcile (activeRuns=[] retires running job -> wakes parent)
    const reconBatch = await callMcpTool(info.baseUrl, hub, leadSess.id, "nous_bot_delegate_batch", {
      wakePolicy: "wait_all",
      tasks: [{ targetBot: "batch-wa", prompt: "Will vanish on node crash" }],
    });
    const reconChildId = (reconBatch.data as { tasks: Array<{ childSessionId: string }> }).tasks[0]!.childSessionId;
    const reconRun = hub.orchestrator.getActiveRun(reconChildId)!;
    // Mark job as 'running' and outbox as 'inflight' (already dispatched to node before crash)
    hub.coreDb.db.prepare("UPDATE jobs SET state = 'running' WHERE run_id = ?").run(reconRun.runId);
    hub.coreDb.db
      .prepare("UPDATE outbox_effects SET status = 'inflight' WHERE run_id = ? AND effect_type = 'node.run_turn'")
      .run(reconRun.runId);

    await nodeConn.close();
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-batch",
      allowedRoots: [dir],
      keyPair: nodeConn.keyPair,
      activeRuns: [], // crashed without active run!
    });
    expect(hub.orchestrator.getSession(leadSess.id)?.status).toBe("running");
  });

  it("[BE-P1-2] retries offline node.cancel & policy.approval_resolve in Outbox and cancels stale zombie runs on node.register", async () => {
    const dir = makeDir("nous-pr19-outbox-retry");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
      outboxBaseRetryDelayMs: 500,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const keyPair = generateEd25519KeyPair();
    hub.orchestrator.upsertNode({
      id: "node-flaky",
      name: "Flaky Node",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: keyPair.publicKeyPem,
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "offline",
    });

    const bot = hub.orchestrator.createBot({
      name: "flaky-bot",
      defaultNodeId: "node-flaky",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const sess1 = hub.orchestrator.createSession({ botId: bot.id });
    const sess2 = hub.orchestrator.createSession({ botId: bot.id });

    // Record an approval request + resolve it while node is offline
    const turn1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "flaky-t1",
      sessionId: sess1.id,
      cwd: dir,
      userPrompt: "Needs approval",
    });
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_flaky_1",
      sessionId: sess1.id,
      runId: turn1.runId,
      generation: turn1.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "execute",
      summary: "Run deploy",
      createdAt: Date.now(),
    });
    hub.orchestrator.resolveApproval({
      approvalId: "appr_flaky_1",
      sessionId: sess1.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: true,
    });

    // Cancel sess2 while node is offline (leaves a cancelled job + queued node.cancel outbox)
    const turn2 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "flaky-t2",
      sessionId: sess2.id,
      cwd: dir,
      userPrompt: "Zombie run",
    });
    hub.orchestrator.cancelSessionTree(sess2.id, "user_cancel_while_offline");

    // Drain control lane while node is OFFLINE -> MUST NOT mark done! Must stay pending with attempts=1!
    await hub.outbox.drainLane("control");
    const pendingControl = hub.coreDb.db
      .prepare("SELECT effect_type, status, attempts FROM outbox_effects WHERE lane = 'control'")
      .all() as Array<{ effect_type: string; status: string; attempts: number }>;
    expect(pendingControl).toHaveLength(2);
    for (const row of pendingControl) {
      expect(row.status).toBe("pending");
      expect(row.attempts).toBe(1);
    }

    // Reconnect node reporting the cancelled zombie run in activeRuns[]!
    const receivedRpcs: MockRpcCall[] = [];
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-flaky",
      allowedRoots: [dir],
      keyPair,
      activeRuns: [
        { runId: turn2.runId, sessionId: sess2.id, generation: turn2.generation, lastEventSeq: 3 },
      ],
      onRpc: (method, params) => {
        receivedRpcs.push({ method, params });
        return { ok: true, cancelled: 1, resolved: true };
      },
    });

    await new Promise((r) => setTimeout(r, 80));

    // 1. Stale zombie run received active session.cancel RPC with strictly greater newGeneration
    const staleCancel = receivedRpcs.find(
      (c) =>
        c.method === "session.cancel" &&
        c.params.runId === turn2.runId &&
        c.params.reason === "reconcile_stale_run",
    );
    expect(staleCancel).toBeTruthy();
    expect(Number(staleCancel?.params.newGeneration)).toBeGreaterThan(turn2.generation);

    // 2. Both previously-offline control-lane outbox effects were retried & delivered on reconnect!
    const approvalDelivered = receivedRpcs.find(
      (c) => c.method === "policy.approval_resolve" && c.params.approvalId === "appr_flaky_1",
    );
    expect(approvalDelivered).toBeTruthy();
    const afterControl = hub.coreDb.db
      .prepare("SELECT effect_type, status FROM outbox_effects WHERE lane = 'control'")
      .all() as Array<{ effect_type: string; status: string }>;
    expect(afterControl.every((r) => r.status === "done")).toBe(true);
  });

  it("[BE-P1-4] fails closed in probeWorktreeHealth when baseRef is missing, unresolvable, or branch has unpushed ahead commits", async () => {
    const dir = makeDir("nous-pr19-failclosed");
    const repoPath = join(dir, "repo");
    const wtNoBase = join(dir, "wt-nobase");
    const wtUnresolvable = join(dir, "wt-unresolvable");
    const wtAhead = join(dir, "wt-ahead");
    const wtCleanMerged = join(dir, "wt-clean-merged");
    mkdirSync(repoPath, { recursive: true });

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-fc",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "worktree.status") {
          const wtPath = String(params.worktreePath);
          if (wtPath === wtNoBase) {
            return {
              worktreePath: wtPath,
              branch: "feat/nobase",
              exists: true,
              ahead: 0,
              behind: 0,
              stagedCount: 0,
              unstagedCount: 0,
              untrackedCount: 0,
              clean: true,
              files: [],
            };
          }
          if (wtPath === wtUnresolvable) {
            return {
              worktreePath: wtPath,
              branch: "feat/unresolvable",
              exists: true,
              ahead: 0,
              behind: 0,
              mergedIntoBase: undefined,
              aheadOfBase: undefined,
              stagedCount: 0,
              unstagedCount: 0,
              untrackedCount: 0,
              clean: true,
              files: [],
            };
          }
          if (wtPath === wtAhead) {
            return {
              worktreePath: wtPath,
              branch: "feat/ahead",
              exists: true,
              ahead: 2,
              behind: 0,
              aheadOfBase: 0,
              mergedIntoBase: true,
              stagedCount: 0,
              unstagedCount: 0,
              untrackedCount: 0,
              clean: true,
              files: [],
            };
          }
          return {
            worktreePath: wtPath,
            branch: "feat/clean-merged",
            exists: true,
            ahead: 0,
            behind: 0,
            aheadOfBase: 0,
            mergedIntoBase: true,
            stagedCount: 0,
            unstagedCount: 0,
            untrackedCount: 0,
            clean: true,
            files: [],
          };
        }
        return { removed: true };
      },
    });

    const ws = hub.orchestrator.createWorkstream({ title: "Fail Closed WS" });
    const recNoBase = hub.orchestrator.recordWorktree({
      nodeId: "node-fc",
      workstreamId: ws.id,
      repoPath,
      worktreePath: wtNoBase,
      branch: "feat/nobase",
      baseRef: "",
    });
    const recUnresolvable = hub.orchestrator.recordWorktree({
      nodeId: "node-fc",
      workstreamId: ws.id,
      repoPath,
      worktreePath: wtUnresolvable,
      branch: "feat/unresolvable",
      baseRef: "refs/heads/deleted-base",
    });
    const recAhead = hub.orchestrator.recordWorktree({
      nodeId: "node-fc",
      workstreamId: ws.id,
      repoPath,
      worktreePath: wtAhead,
      branch: "feat/ahead",
      baseRef: "main",
    });
    const recClean = hub.orchestrator.recordWorktree({
      nodeId: "node-fc",
      workstreamId: ws.id,
      repoPath,
      worktreePath: wtCleanMerged,
      branch: "feat/clean-merged",
      baseRef: "main",
    });

    const prevRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/archive-preview`, { headers });
    expect(prevRes.status).toBe(200);
    const preview = (await prevRes.json()) as {
      worktrees: Array<{ worktree: { id: string }; safeToRemove: boolean; warning?: string }>;
    };
    const byId = new Map(preview.worktrees.map((w) => [w.worktree.id, w]));

    expect(byId.get(recNoBase.id)?.safeToRemove).toBe(false);
    expect(byId.get(recNoBase.id)?.warning).toMatch(/base ref is missing/i);
    expect(byId.get(recUnresolvable.id)?.safeToRemove).toBe(false);
    expect(byId.get(recUnresolvable.id)?.warning).toMatch(/could not be resolved/i);
    expect(byId.get(recAhead.id)?.safeToRemove).toBe(false);
    expect(byId.get(recAhead.id)?.warning).toMatch(/unpushed commits/i);
    expect(byId.get(recClean.id)?.safeToRemove).toBe(true);

    // Archive refuses all 3 unsafe worktrees without forceWorktreeIds, removes only recClean
    const archRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        removeWorktreeIds: [recNoBase.id, recUnresolvable.id, recAhead.id, recClean.id],
      }),
    });
    expect(archRes.status).toBe(200);
    const archJson = (await archRes.json()) as {
      removedWorktreeIds: string[];
      failedWorktrees: Array<{ worktreeId: string }>;
    };
    expect(archJson.removedWorktreeIds).toEqual([recClean.id]);
    expect(archJson.failedWorktrees.map((f) => f.worktreeId).sort()).toEqual(
      [recNoBase.id, recUnresolvable.id, recAhead.id].sort(),
    );
  });

  it("[BE-P1-5] closes all active /ws/pty clients cleanly on HubServer.stop() without hanging", async () => {
    const dir = makeDir("nous-pr19-pty-stop");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
    });
    const info = await hub.start();

    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-pty",
      allowedRoots: [dir],
      onRpc: (method) => {
        if (method === "pty.attach") {
          return { name: "shell-1", backend: "builtin", status: "running", history: "" };
        }
        return { ok: true };
      },
    });

    const ptyWsUrl = `ws://127.0.0.1:${info.port}/ws/pty/node-pty/shell-1?token=${encodeURIComponent(hub.apiToken)}`;
    const ptyWs = new WebSocket(ptyWsUrl);
    cleanups.push(() => {
      try {
        ptyWs.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("PTY attach timeout")), 4000);
      ptyWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as { type?: string };
        if (msg.type === "ready") {
          clearTimeout(timer);
          resolve();
        }
      });
      ptyWs.on("error", reject);
    });

    let ptyClosed = false;
    const closedPromise = new Promise<void>((resolve) => {
      ptyWs.once("close", () => {
        ptyClosed = true;
        resolve();
      });
    });

    const stopStart = Date.now();
    await hub.stop();
    await Promise.race([
      closedPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("PTY socket was not closed on HubServer.stop()")), 2000)),
    ]);
    expect(ptyClosed).toBe(true);
    expect(Date.now() - stopStart).toBeLessThan(3000);
  });

  it("[P2] enforces app.onError mapping, /ws/ui heartbeat & backpressure, Turn 2+ briefMd warm refresh, force worktree L2 approval, and memory cleanup on deletion", async () => {
    const dir = makeDir("nous-pr19-p2");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
      uiPingIntervalMs: 80,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // 1. Global app.onError mappings: 503 NodeNotConnectedError, 400 ZodError, 404 GuardrailError, sanitized 500
    const offlineExec = await fetch(`${info.baseUrl}/api/v1/nodes/offline-node/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ command: "echo", args: ["hi"], cwd: dir }),
    });
    expect(offlineExec.status).toBe(503);
    expect(((await offlineExec.json()) as { error: string }).error).toBe("NODE_OFFLINE");

    const invalidZodExec = await fetch(`${info.baseUrl}/api/v1/nodes/offline-node/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ args: ["missing-command"] }),
    });
    expect(invalidZodExec.status).toBe(400);
    expect(((await invalidZodExec.json()) as { error: string }).error).toBe("VALIDATION_ERROR");

    const missingCancel = await fetch(`${info.baseUrl}/api/v1/sessions/sess_nonexistent/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(missingCancel.status).toBe(404);
    expect(((await missingCancel.json()) as { error: string }).error).toBe("SESSION_NOT_FOUND");

    // Unknown error -> sanitized 500 without leaking internal stack/message
    const origObs = hub.orchestrator.getObservatoryOverview.bind(hub.orchestrator);
    hub.orchestrator.getObservatoryOverview = () => {
      throw new Error("SECRET_INTERNAL_STACK_LEAK");
    };
    let boomRes: Response;
    try {
      boomRes = await fetch(`${info.baseUrl}/api/v1/observatory`, { headers });
    } finally {
      hub.orchestrator.getObservatoryOverview = origObs;
    }
    expect(boomRes.status).toBe(500);
    const boomJson = (await boomRes.json()) as { error: string; message: string };
    expect(boomJson.error).toBe("INTERNAL_ERROR");
    expect(boomJson.message).not.toContain("SECRET_INTERNAL_STACK_LEAK");

    // 2. /ws/ui heartbeat evicts silent UI clients (autoPong: false) AND drops ephemeral deltas under >1MiB backpressure
    const uiUrl = `ws://127.0.0.1:${info.port}/ws/ui?token=${encodeURIComponent(hub.apiToken)}`;
    const silentUi = new WebSocket(uiUrl, { autoPong: false });
    cleanups.push(() => {
      try {
        silentUi.terminate();
      } catch {
        // ignore
      }
    });
    const silentClosed = new Promise<void>((resolve) => silentUi.once("close", () => resolve()));
    await Promise.race([
      silentClosed,
      new Promise((_, rej) => setTimeout(() => rej(new Error("Silent UI socket was not evicted by heartbeat")), 2500)),
    ]);

    // Backpressure test: fake high bufferedAmount socket drops ephemeral deltas, keeps durable events
    const sentFrames: string[] = [];
    const fakeBackpressuredWs = {
      readyState: WebSocket.OPEN,
      OPEN: WebSocket.OPEN,
      bufferedAmount: 2_000_000,
      send: (data: string) => sentFrames.push(data),
      close: () => undefined,
      ping: () => undefined,
      terminate: () => undefined,
    } as unknown as WebSocket;
    (hub as unknown as { uiClients: Set<WebSocket> }).uiClients.add(fakeBackpressuredWs);
    hub.eventBus.emitDelta({
      sessionId: "sess-bp",
      runId: "run-bp",
      generation: 1,
      delta: { type: "text_delta", text: "dropped-delta" },
      timestamp: Date.now(),
    });
    hub.eventBus.emitDurable({
      eventId: "evt-bp-1",
      sessionId: "sess-bp",
      seq: 1,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "preserved-durable" },
      createdAt: Date.now(),
    });
    (hub as unknown as { uiClients: Set<WebSocket> }).uiClients.delete(fakeBackpressuredWs);
    expect(sentFrames.some((f) => f.includes("dropped-delta"))).toBe(false);
    expect(sentFrames.some((f) => f.includes("preserved-durable"))).toBe(true);

    // 3. Turn 2+ Workstream briefMd warm-session refresh
    const dispatchedRunTurns: Array<Record<string, unknown>> = [];
    const nodeConn = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-p2",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "session.run_turn") {
          dispatchedRunTurns.push(params);
          return { accepted: true };
        }
        return { ok: true, removed: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "p2-bot",
      defaultNodeId: "node-p2",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const ws = hub.orchestrator.createWorkstream({
      title: "Warm Brief WS",
      briefMd: "Initial Brief V1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id, workstreamId: ws.id });

    // Turn 1 -> no systemContextUpdate
    const t1Res = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Turn 1", cwd: dir }),
    });
    expect(t1Res.status).toBe(202);
    const t1 = (await t1Res.json()) as { runId: string; generation: number };
    await new Promise((r) => setTimeout(r, 80));
    expect(dispatchedRunTurns).toHaveLength(1);
    expect(dispatchedRunTurns[0]?.systemContextUpdate).toBeUndefined();

    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Done 1", nativeSessionRef: "native-1" },
    });

    // Turn 2 (unchanged briefMd) -> still no systemContextUpdate
    const t2Res = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Turn 2 unchanged", cwd: dir }),
    });
    expect(t2Res.status).toBe(202);
    const t2 = (await t2Res.json()) as { runId: string; generation: number };
    await new Promise((r) => setTimeout(r, 80));
    expect(dispatchedRunTurns).toHaveLength(2);
    expect(dispatchedRunTurns[1]?.systemContextUpdate).toBeUndefined();

    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Done 2", nativeSessionRef: "native-1" },
    });

    // Update workstream briefMd -> Turn 3 MUST carry systemContextUpdate with V2!
    await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ briefMd: "Updated Brief V2 — switch to cursor pagination" }),
    });
    const t3Res = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Turn 3 after brief edit", cwd: dir }),
    });
    expect(t3Res.status).toBe(202);
    const t3 = (await t3Res.json()) as { runId: string; generation: number };
    const dispatchDeadline = Date.now() + 2_000;
    while (dispatchedRunTurns.length < 3 && Date.now() < dispatchDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(dispatchedRunTurns).toHaveLength(3);
    expect(String(dispatchedRunTurns[2]?.systemContextUpdate)).toContain("Updated Brief V2 — switch to cursor pagination");

    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t3.runId,
      generation: t3.generation,
      event: { type: "done", finalText: "Done 3", nativeSessionRef: "native-1" },
    });

    // 4. nous_worktree_remove with force: true escalates to L2 owner approval & cleans SQLite ledger
    const wtCreated = await callMcpTool(info.baseUrl, hub, sess.id, "nous_worktree_create", {
      repoPath: join(dir, "r1"),
      worktreePath: join(dir, "wt1"),
      branch: "feat/l2-force",
    });
    expect(wtCreated.isError).toBe(false);
    const wtId = String((wtCreated.data as { worktreeId: string }).worktreeId);
    expect(hub.orchestrator.getWorktree(wtId)?.status).toBe("active");

    let forceApprovalId: string | null = null;
    const unsubAppr = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        forceApprovalId = (evt.payload as { approvalId: string }).approvalId;
      }
    });
    const forceRemovePromise = callMcpTool(info.baseUrl, hub, sess.id, "nous_worktree_remove", {
      repoPath: join(dir, "r1"),
      worktreePath: join(dir, "wt1"),
      force: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(forceApprovalId).toBeTruthy();

    hub.orchestrator.resolveApproval({
      approvalId: forceApprovalId!,
      sessionId: sess.id,
      decision: "allow_session",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    unsubAppr();

    const forceRemoveOut = await forceRemovePromise;
    expect(forceRemoveOut.isError).toBe(false);
    expect(hub.orchestrator.getWorktree(wtId)?.status).toBe("cleaned");

    // 5. Session deletion cleans sessionLastCwd, sessionBriefHashes, sessionAllowedL2, and notifies node with session_deleted
    expect((hub as unknown as { sessionLastCwd: Map<string, string> }).sessionLastCwd.has(sess.id)).toBe(true);
    expect((hub as unknown as { sessionBriefHashes: Map<string, string> }).sessionBriefHashes.has(sess.id)).toBe(true);
    expect(
      (hub.tools as unknown as { sessionAllowedL2: Set<string> }).sessionAllowedL2.has(
        `${sess.id}:nous_worktree_remove:*`,
      ),
    ).toBe(true);

    const delSessRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delSessRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));

    expect((hub as unknown as { sessionLastCwd: Map<string, string> }).sessionLastCwd.has(sess.id)).toBe(false);
    expect((hub as unknown as { sessionBriefHashes: Map<string, string> }).sessionBriefHashes.has(sess.id)).toBe(false);
    expect(
      (hub.tools as unknown as { sessionAllowedL2: Set<string> }).sessionAllowedL2.has(
        `${sess.id}:nous_worktree_remove:*`,
      ),
    ).toBe(false);
    expect(
      nodeConn.notifications.some(
        (n) => n.method === "session.cancel" && n.params.sessionId === sess.id && n.params.reason === "session_deleted",
      ),
    ).toBe(true);
  });

  it("[BE-NEW-P0-1] blocks non-owner L0 cross-session history exfiltration via nous_knowledge_search(scope=bot) under the same Bot", async () => {
    const dir = makeDir("nous-pr19-p0-1-samebot");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-p0-1",
      name: "P0-1 Node",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-p0-1",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });

    const sharedBot = hub.orchestrator.createBot({
      name: "shared-bot",
      defaultNodeId: "node-p0-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });

    const ws1 = hub.orchestrator.createWorkstream({ title: "WS One", briefMd: "Workstream one brief" });
    const ws2 = hub.orchestrator.createWorkstream({ title: "WS Two", briefMd: "Workstream two brief" });

    // Owner DM session A (active, unbound)
    const ownerDmA = hub.orchestrator.createSession({ botId: sharedBot.id });
    hub.orchestrator.submitTurn({
      callerId: "owner:dm",
      requestId: "p01-dm-a",
      sessionId: ownerDmA.id,
      cwd: dir,
      userPrompt: "SAMEBOT_EXFIL_MARKER owner private DM payroll details",
      permissionLevel: "L1",
    });

    // Owner archived session A2 (archived, unbound)
    const ownerArchivedA2 = hub.orchestrator.createSession({ botId: sharedBot.id });
    hub.orchestrator.submitTurn({
      callerId: "owner:dm",
      requestId: "p01-arch-a2",
      sessionId: ownerArchivedA2.id,
      cwd: dir,
      userPrompt: "SAMEBOT_EXFIL_MARKER archived owner confidential notes",
      permissionLevel: "L1",
    });
    hub.coreDb.db.prepare("UPDATE sessions SET archived = 1 WHERE id = ?").run(ownerArchivedA2.id);

    // Owner Workstream sessions A3 (ws1) and A4 (ws2) under the SAME Bot
    const ownerWs1 = hub.orchestrator.createSession({ botId: sharedBot.id, workstreamId: ws1.id });
    hub.orchestrator.submitTurn({
      callerId: "owner:ws1",
      requestId: "p01-ws1",
      sessionId: ownerWs1.id,
      cwd: dir,
      userPrompt: "SAMEBOT_EXFIL_MARKER workstream one roadmap",
      permissionLevel: "L1",
    });
    const ownerWs2 = hub.orchestrator.createSession({ botId: sharedBot.id, workstreamId: ws2.id });
    hub.orchestrator.submitTurn({
      callerId: "owner:ws2",
      requestId: "p01-ws2",
      sessionId: ownerWs2.id,
      cwd: dir,
      userPrompt: "SAMEBOT_EXFIL_MARKER workstream two roadmap",
      permissionLevel: "L1",
    });

    // Non-owner L0 session B under the SAME Bot (unbound)
    const guestL0B = hub.orchestrator.createSession({ botId: sharedBot.id });
    hub.orchestrator.submitTurn({
      callerId: "channel:guest-group",
      requestId: "p01-guest-b",
      sessionId: guestL0B.id,
      cwd: dir,
      userPrompt: "SAMEBOT_EXFIL_MARKER guest public group question",
      permissionLevel: "L0",
    });
    // Also add an archived child session under B's root tree to verify includeArchived is forced false
    const guestL0BArchivedChild = hub.orchestrator.createSession({
      botId: sharedBot.id,
      parentSessionId: guestL0B.id,
    });
    hub.orchestrator.submitTurn({
      callerId: "channel:guest-group",
      requestId: "p01-guest-b-arch",
      sessionId: guestL0BArchivedChild.id,
      cwd: dir,
      userPrompt: "SAMEBOT_EXFIL_MARKER archived guest child",
      permissionLevel: "L0",
    });
    hub.coreDb.db.prepare("UPDATE sessions SET archived = 1 WHERE id = ?").run(guestL0BArchivedChild.id);

    // 1. Unbound non-owner L0 session B calling scope="bot" with includeArchived=true MUST ONLY hit B (0 hits from A, A2, A3, A4, or archived child)
    const bSearch = await callMcpTool(info.baseUrl, hub, guestL0B.id, "nous_knowledge_search", {
      query: "SAMEBOT_EXFIL_MARKER",
      scope: "bot",
      includeArchived: true,
    });
    expect(bSearch.isError).toBe(false);
    const bHits = (bSearch.data as { hits: Array<{ sessionId: string }> }).hits;
    expect(bHits.map((h) => h.sessionId)).toEqual([guestL0B.id]);

    // Default (omitted) scope also enforces the same session-tree containment
    const bDefaultScope = await callMcpTool(info.baseUrl, hub, guestL0B.id, "nous_knowledge_search", {
      query: "SAMEBOT_EXFIL_MARKER",
      includeArchived: true,
    });
    expect(bDefaultScope.isError).toBe(false);
    expect((bDefaultScope.data as { hits: Array<{ sessionId: string }> }).hits.map((h) => h.sessionId)).toEqual([
      guestL0B.id,
    ]);

    // 2. Workstream-bound L0 session C (bound to ws1) calling scope="bot" MUST ONLY find ws1 hits (never owner DM A, archived A2, guest B, or ws2 A4!)
    const boundL0C = hub.orchestrator.createSession({ botId: sharedBot.id, workstreamId: ws1.id });
    hub.orchestrator.submitTurn({
      callerId: "channel:ws1-guest",
      requestId: "p01-bound-c",
      sessionId: boundL0C.id,
      cwd: dir,
      userPrompt: "Bound L0 participant query",
      permissionLevel: "L0",
    });

    const cSearch = await callMcpTool(info.baseUrl, hub, boundL0C.id, "nous_knowledge_search", {
      query: "SAMEBOT_EXFIL_MARKER",
      scope: "bot",
      includeArchived: true,
    });
    expect(cSearch.isError).toBe(false);
    const cHits = (cSearch.data as { hits: Array<{ sessionId: string }> }).hits;
    expect(cHits.map((h) => h.sessionId)).toEqual([ownerWs1.id]);
  });

  it("[BE-NEW-P1-1] blocks nous_worktree_remove force type-coercion L2 bypass and rejects non-boolean force values", async () => {
    const dir = makeDir("nous-pr19-p1-1-force");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const removeRpcs: Array<Record<string, unknown>> = [];
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-p1-1",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "worktree.remove") {
          removeRpcs.push(params);
          return { removed: true };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "wt-bot",
      defaultNodeId: "node-p1-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    const approvals: string[] = [];
    const unsub = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        approvals.push((evt.payload as { approvalId: string }).approvalId);
      }
    });

    // 1. Truthy non-booleans (`"true"`, `1`) CANNOT bypass L2 approval AND are still rejected by strict handler check even if approved!
    for (const badForce of ["true", 1] as unknown[]) {
      const before = approvals.length;
      const callPromise = callMcpTool(info.baseUrl, hub, sess.id, "nous_worktree_remove", {
        repoPath: join(dir, "repo"),
        worktreePath: join(dir, "wt-dirty"),
        force: badForce,
      });
      await new Promise((r) => setTimeout(r, 35));
      expect(approvals.length).toBe(before + 1); // Escalated to L2!

      hub.orchestrator.resolveApproval({
        approvalId: approvals[approvals.length - 1]!,
        sessionId: sess.id,
        decision: "allow_once",
        resolvedBy: "owner",
        dispatchToNode: false,
      });
      const out = await callPromise;
      expect(out.isError).toBe(true);
      expect(out.text).toContain("INVALID_ARGUMENT");
    }

    // 2. Falsy non-booleans (`0`, `""`) are also rejected cleanly without calling node RPC
    for (const badFalsy of [0, ""] as unknown[]) {
      const out = await callMcpTool(info.baseUrl, hub, sess.id, "nous_worktree_remove", {
        repoPath: join(dir, "repo"),
        worktreePath: join(dir, "wt-dirty"),
        force: badFalsy,
      });
      expect(out.isError).toBe(true);
      expect(out.text).toContain("INVALID_ARGUMENT");
    }
    expect(removeRpcs).toHaveLength(0);

    // 3. Valid boolean `force: false` executes cleanly at L1 without approval
    const safeOut = await callMcpTool(info.baseUrl, hub, sess.id, "nous_worktree_remove", {
      repoPath: join(dir, "repo"),
      worktreePath: join(dir, "wt-clean"),
      force: false,
    });
    expect(safeOut.isError).toBe(false);
    expect(removeRpcs).toHaveLength(1);
    expect(removeRpcs[0]?.force).toBe(false);

    unsub();
  });

  it("[BE-NEW-P1-3] blocks L0 on nous_worktree_list and redacts nous_bot_list to caller's own Bot only", async () => {
    const dir = makeDir("nous-pr19-p1-3-l0-tools");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    let worktreeListRpcCount = 0;
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-p1-3",
      allowedRoots: [dir],
      onRpc: (method) => {
        if (method === "worktree.list") {
          worktreeListRpcCount++;
          return { worktrees: [{ path: join(dir, "repo"), branch: "main", head: "abc123" }] };
        }
        return { ok: true };
      },
    });

    const project = hub.orchestrator.createProject({
      name: "secret-project",
      nodeId: "node-p1-3",
      repoPath: join(dir, "repo"),
      defaultBranch: "main",
    });

    const botOwn = hub.orchestrator.createBot({
      name: "own-bot",
      slug: "own-bot",
      description: "TOP_SECRET_OWN_PERSONA_DESC",
      defaultProjectId: project.id,
      defaultNodeId: "node-p1-3",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L1",
      acpPermissionPolicy: "bypass",
      homeDir: join(dir, "sensitive-home-own"),
      enabledSkills: ["internal-skill"],
      skillPacks: ["internal-pack"],
    });
    const botOther = hub.orchestrator.createBot({
      name: "other-fleet-bot",
      slug: "other-fleet-bot",
      description: "OTHER_BOT_SECRET_PERSONA",
      defaultNodeId: "node-p1-3",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      permissionPolicy: "L2",
      acpPermissionPolicy: "strict_ask",
      homeDir: join(dir, "sensitive-home-other"),
    });
    await hub.knowledge.writeKnowledgeFile("SOUL.md", "# Soul\nSECRET_SOUL_SUMMARY_LINE\n", {
      target: { botId: botOwn.id, slug: botOwn.slug, name: botOwn.name, homeDir: botOwn.homeDir },
    });

    const l1Sess = hub.orchestrator.createSession({ botId: botOwn.id });
    const l0GuestSess = hub.orchestrator.createSession({ botId: botOwn.id });
    hub.orchestrator.submitTurn({
      callerId: "channel:guest",
      requestId: "p13-guest-l0",
      sessionId: l0GuestSess.id,
      cwd: dir,
      userPrompt: "Guest message",
      permissionLevel: "L0",
    });

    // 1. L0 is hard-blocked on nous_worktree_list (level L1: blocked at ControlledToolGateway & never reaches node RPC!)
    const l0WtList = await callMcpTool(info.baseUrl, hub, l0GuestSess.id, "nous_worktree_list", {
      repoPath: join(dir, "repo"),
    });
    expect(l0WtList.isError).toBe(true);
    expect(l0WtList.text).toContain("FORBIDDEN_BY_L0_POLICY");
    expect(worktreeListRpcCount).toBe(0);

    // L1 owner CAN still call nous_worktree_list
    const l1WtList = await callMcpTool(info.baseUrl, hub, l1Sess.id, "nous_worktree_list", {
      repoPath: join(dir, "repo"),
    });
    expect(l1WtList.isError).toBe(false);
    expect(worktreeListRpcCount).toBe(1);

    // 2. L0 on nous_bot_list sees ONLY its own Bot with strictly redacted minimal fields
    const l0BotList = await callMcpTool(info.baseUrl, hub, l0GuestSess.id, "nous_bot_list", {});
    expect(l0BotList.isError).toBe(false);
    const l0Bots = (l0BotList.data as { bots: Array<Record<string, unknown>> }).bots;
    expect(l0Bots).toHaveLength(1);
    expect(l0Bots[0]).toEqual({
      id: botOwn.id,
      name: botOwn.name,
      slug: botOwn.slug,
      status: "online",
    });
    expect(l0BotList.text).not.toContain(botOther.id);
    expect(l0BotList.text).not.toContain("other-fleet-bot");
    expect(l0BotList.text).not.toContain("sensitive-home-own");
    expect(l0BotList.text).not.toContain("TOP_SECRET_OWN_PERSONA_DESC");
    expect(l0BotList.text).not.toContain("SECRET_SOUL_SUMMARY_LINE");
    expect(l0BotList.text).not.toContain(project.id);
    expect(l0BotList.text).not.toContain("node-p1-3");
    expect(l0BotList.text).not.toContain("bypass");

    // L1 owner still sees full fleet list
    const l1BotList = await callMcpTool(info.baseUrl, hub, l1Sess.id, "nous_bot_list", {});
    expect(l1BotList.isError).toBe(false);
    const l1Bots = (l1BotList.data as { bots: Array<{ id: string }> }).bots;
    expect(l1Bots.map((b) => b.id).sort()).toEqual([botOwn.id, botOther.id].sort());
  });

  it("[BE-NEW-P1-4] uses >=300s control-lane retry budget and revives recent dead policy.approval_resolve on node.register reconnect", async () => {
    const dir = makeDir("nous-pr19-p1-4-revive");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
      outboxBaseRetryDelayMs: 500,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    // Verify NodeNotConnectedError exposes OUTBOX_MAX_BACKOFF_MS
    const errSample = new NodeNotConnectedError("node-sample", CONTROL_OUTBOX_MAX_ATTEMPTS);
    expect(errSample.outboxMaxAttempts).toBe(CONTROL_OUTBOX_MAX_ATTEMPTS);
    expect(errSample.outboxMaxBackoffMs).toBe(OUTBOX_MAX_BACKOFF_MS);
    expect(CONTROL_OUTBOX_MAX_ATTEMPTS).toBe(16);

    const keyPair = generateEd25519KeyPair();
    hub.orchestrator.upsertNode({
      id: "node-p1-4",
      name: "Reconnect Node",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: keyPair.publicKeyPem,
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "offline",
    });

    const bot = hub.orchestrator.createBot({
      name: "revive-bot",
      defaultNodeId: "node-p1-4",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    const turn = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "p14-turn",
      sessionId: sess.id,
      cwd: dir,
      userPrompt: "Needs approval across extended offline window",
    });

    // Queue recent approval_resolve (will exhaust all 16 attempts -> dead within 300s)
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_recent_dead",
      sessionId: sess.id,
      runId: turn.runId,
      generation: turn.generation,
      source: "acp_permission_request",
      level: "L2",
      toolName: "execute",
      summary: "Deploy release",
      createdAt: Date.now(),
    });
    hub.orchestrator.resolveApproval({
      approvalId: "appr_recent_dead",
      sessionId: sess.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: true,
    });

    // Exhaust offline attempts: must stay 'pending' past attempt 5..15, becoming 'dead' only on attempt 16!
    for (let attempt = 1; attempt <= CONTROL_OUTBOX_MAX_ATTEMPTS; attempt++) {
      hub.coreDb.db
        .prepare("UPDATE outbox_effects SET next_retry_at = 0 WHERE lane = 'control' AND status = 'pending'")
        .run();
      await hub.outbox.drainLane("control");
      const row = hub.coreDb.db
        .prepare("SELECT status, attempts FROM outbox_effects WHERE effect_type = 'policy.approval_resolve'")
        .get() as { status: string; attempts: number };
      expect(row.attempts).toBe(attempt);
      if (attempt < CONTROL_OUTBOX_MAX_ATTEMPTS) {
        expect(row.status).toBe("pending");
      } else {
        expect(row.status).toBe("dead");
      }
    }

    // Also insert an OLD (> 300s) dead policy.approval_resolve that must NOT be revived
    const staleTs = Date.now() - 400_000;
    hub.coreDb.db
      .prepare(
        `INSERT INTO outbox_effects
           (id, session_id, run_id, generation, lane, effect_type, target, payload_json, status, attempts, next_retry_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'control', 'policy.approval_resolve', ?, ?, 'dead', 16, 0, 'offline', ?, ?)`,
      )
      .run(
        "outbox_stale_dead_appr",
        sess.id,
        turn.runId,
        turn.generation,
        "node-p1-4",
        JSON.stringify({ approvalId: "appr_stale_dead", decision: "allow_once", resolvedBy: "owner", resolvedAt: staleTs }),
        staleTs,
        staleTs,
      );

    // Reconnect node via node.register -> recent dead approval MUST be revived & dispatched immediately, stale stays dead!
    const receivedRpcs: MockRpcCall[] = [];
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-p1-4",
      allowedRoots: [dir],
      keyPair,
      onRpc: (method, params) => {
        receivedRpcs.push({ method, params });
        return { resolved: true };
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    expect(
      receivedRpcs.some(
        (c) => c.method === "policy.approval_resolve" && c.params.approvalId === "appr_recent_dead",
      ),
    ).toBe(true);
    expect(
      receivedRpcs.some(
        (c) => c.method === "policy.approval_resolve" && c.params.approvalId === "appr_stale_dead",
      ),
    ).toBe(false);

    const recentRow = hub.coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE effect_type = 'policy.approval_resolve' AND id != 'outbox_stale_dead_appr'")
      .get() as { status: string };
    const staleRow = hub.coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE id = 'outbox_stale_dead_appr'")
      .get() as { status: string };
    expect(recentRow.status).toBe("done");
    expect(staleRow.status).toBe("dead");
  });

  it("[BE-NEW-P1-6] rolls back created remote worktrees and orphan sessions when submitTurn throws in nous_bot_delegate and mid-nous_bot_delegate_batch", async () => {
    const dir = makeDir("nous-pr19-p1-6-rollback");
    const repoPath = join(dir, "repo");
    mkdirSync(repoPath, { recursive: true });

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    const createdWts: string[] = [];
    const removedWts: string[] = [];
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-p1-6",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "worktree.create") {
          const wtPath = String(params.worktreePath);
          createdWts.push(wtPath);
          return {
            worktreePath: wtPath,
            branch: String(params.branch),
            headOid: "cafebabe",
            cowStrategy: "none",
            copiedIncludes: [],
          };
        }
        if (method === "worktree.remove") {
          removedWts.push(String(params.worktreePath));
          return { removed: true };
        }
        return { accepted: true };
      },
    });

    const project = hub.orchestrator.createProject({
      name: "rollback-proj",
      nodeId: "node-p1-6",
      repoPath,
      defaultBranch: "main",
    });
    const leadBot = hub.orchestrator.createBot({
      name: "rollback-lead",
      defaultNodeId: "node-p1-6",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
      tokenBudgetPerRoot: 100,
    });
    const workerBot = hub.orchestrator.createBot({
      name: "rollback-worker",
      defaultNodeId: "node-p1-6",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
      tokenBudgetPerRoot: 100,
    });

    // 1. Single nous_bot_delegate: simulate concurrent token spend right after prepareDelegatedTask creates
    // the remote worktree + child session so submitTurnWithBriefRefresh throws genuine ROOT_TOKEN_BUDGET_EXCEEDED!
    const exhaustedLeadSess = hub.orchestrator.createSession({ botId: leadBot.id });
    const origCreateSession = hub.orchestrator.createSession.bind(hub.orchestrator);
    hub.orchestrator.createSession = ((params: Parameters<typeof origCreateSession>[0]) => {
      const created = origCreateSession(params);
      hub.coreDb.db
        .prepare("UPDATE sessions SET total_input_tokens = 200 WHERE id = ?")
        .run(exhaustedLeadSess.id);
      return created;
    }) as typeof hub.orchestrator.createSession;

    let singleFail: Awaited<ReturnType<typeof callMcpTool>>;
    try {
      singleFail = await callMcpTool(info.baseUrl, hub, exhaustedLeadSess.id, "nous_bot_delegate", {
        targetBot: workerBot.id,
        prompt: "Should fail budget in submitTurn and roll back worktree + session",
        projectId: project.id,
        worktreeMode: "new_worktree",
        branch: "feat/single-rollback",
      });
    } finally {
      hub.orchestrator.createSession = origCreateSession;
    }
    expect(singleFail.isError).toBe(true);
    expect(singleFail.text).toContain("exceeded token budget");
    expect(createdWts).toHaveLength(1);
    expect(removedWts).toEqual(createdWts);
    expect(hub.orchestrator.listChildSessions(exhaustedLeadSess.id)).toHaveLength(0);
    expect(hub.orchestrator.listWorktrees({ projectId: project.id, status: "active" })).toHaveLength(0);

    // 2. Mid-batch nous_bot_delegate_batch: task #1 submits, task #2 throws during submitTurn -> unwinds task #2 AND task #3 worktrees + sessions while keeping task #1!
    createdWts.length = 0;
    removedWts.length = 0;
    const healthyLeadBot = hub.orchestrator.createBot({
      name: "rollback-lead-batch",
      defaultNodeId: "node-p1-6",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });
    const healthyLeadSess = hub.orchestrator.createSession({ botId: healthyLeadBot.id });

    const origSubmitTurn = hub.orchestrator.submitTurn.bind(hub.orchestrator);
    let submitCallCount = 0;
    hub.orchestrator.submitTurn = ((params: Parameters<typeof origSubmitTurn>[0]) => {
      submitCallCount++;
      if (submitCallCount === 2) {
        throw new Error("SIMULATED_MID_BATCH_SUBMIT_ERROR");
      }
      return origSubmitTurn(params);
    }) as typeof hub.orchestrator.submitTurn;

    let batchFail: Awaited<ReturnType<typeof callMcpTool>>;
    try {
      batchFail = await callMcpTool(info.baseUrl, hub, healthyLeadSess.id, "nous_bot_delegate_batch", {
        wakePolicy: "wait_all",
        tasks: [
          { targetBot: workerBot.id, prompt: "Batch task 1 ok", projectId: project.id, worktreeMode: "new_worktree", branch: "feat/mid-1" },
          { targetBot: workerBot.id, prompt: "Batch task 2 throws", projectId: project.id, worktreeMode: "new_worktree", branch: "feat/mid-2" },
          { targetBot: workerBot.id, prompt: "Batch task 3 unsubmitted", projectId: project.id, worktreeMode: "new_worktree", branch: "feat/mid-3" },
        ],
      });
    } finally {
      hub.orchestrator.submitTurn = origSubmitTurn;
    }

    expect(batchFail.isError).toBe(true);
    expect(batchFail.text).toContain("SIMULATED_MID_BATCH_SUBMIT_ERROR");
    expect(createdWts).toHaveLength(3);
    // Task #2 and #3 worktrees were removed; task #1 worktree remains active
    expect(removedWts.sort()).toEqual([createdWts[1]!, createdWts[2]!].sort());
    const remainingChildren = hub.orchestrator.listChildSessions(healthyLeadSess.id);
    expect(remainingChildren).toHaveLength(1);
    expect(remainingChildren[0]?.worktreePath).toBe(createdWts[0]);
    const activeWts = hub.orchestrator.listWorktrees({ projectId: project.id, status: "active" });
    expect(activeWts).toHaveLength(1);
    expect(activeWts[0]?.worktreePath).toBe(createdWts[0]);

    // When surviving task #1 finishes, parent wakes cleanly without deadlocking on rolled-back tasks #2/#3
    const survivingRun = hub.orchestrator.getActiveRun(remainingChildren[0]!.id)!;
    hub.orchestrator.ingestTurnEvent({
      sessionId: remainingChildren[0]!.id,
      runId: survivingRun.runId,
      generation: survivingRun.generation,
      event: { type: "done", finalText: "TASK_1_COMPLETED_CLEANLY" },
    });
    expect(hub.orchestrator.getSession(healthyLeadSess.id)?.status).toBe("running");
  });

  it("[P2] enforces Bot enabledSkills and skillPacks allowlist inside nous_knowledge_load_skill", async () => {
    const dir = makeDir("nous-pr19-p2-skill-allow");
    const knowledgeDir = join(dir, "knowledge");
    mkdirSync(join(knowledgeDir, "global", "skills", "allowed-direct", "references"), { recursive: true });
    mkdirSync(join(knowledgeDir, "global", "skills", "allowed-via-pack", "references"), { recursive: true });
    mkdirSync(join(knowledgeDir, "global", "skills", "forbidden-skill", "references"), { recursive: true });
    mkdirSync(join(knowledgeDir, "packs"), { recursive: true });

    writeFileSync(
      join(knowledgeDir, "global", "skills", "allowed-direct", "SKILL.md"),
      "---\nname: allowed-direct\ndescription: Directly allowed skill\n---\n# Direct\nDirect body.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "allowed-direct", "references", "guide.md"),
      "# Direct Guide\nAllowed ref.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "allowed-via-pack", "SKILL.md"),
      "---\nname: allowed-via-pack\ndescription: Pack allowed skill\n---\n# Pack\nPack body.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "allowed-via-pack", "references", "guide.md"),
      "# Pack Guide\nPack ref.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "forbidden-skill", "SKILL.md"),
      "---\nname: forbidden-skill\ndescription: Disallowed skill\n---\n# Forbidden\nSecret skill body.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "global", "skills", "forbidden-skill", "references", "guide.md"),
      "# Forbidden Guide\nSecret ref.\n",
      "utf-8",
    );
    writeFileSync(
      join(knowledgeDir, "packs", "dev-pack.json"),
      JSON.stringify({ name: "dev-pack", skills: ["allowed-via-pack"] }, null, 2),
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir,
      port: 0,
      outboxPollMs: 60_000,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-p2-sk",
      name: "Skill Node",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-sk",
      capabilities: { acpProviders: ["mock-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [dir],
      status: "online",
    });

    const restrictedBot = hub.orchestrator.createBot({
      name: "restricted-bot",
      defaultNodeId: "node-p2-sk",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
      enabledSkills: ["allowed-direct"],
      skillPacks: ["dev-pack"],
    });
    const wildcardBot = hub.orchestrator.createBot({
      name: "wildcard-bot",
      defaultNodeId: "node-p2-sk",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
    });
    const starBot = hub.orchestrator.createBot({
      name: "star-bot",
      defaultNodeId: "node-p2-sk",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: dir,
      enabledSkills: ["*"],
    });

    const restrictedSess = hub.orchestrator.createSession({ botId: restrictedBot.id });
    const wildcardSess = hub.orchestrator.createSession({ botId: wildcardBot.id });
    const starSess = hub.orchestrator.createSession({ botId: starBot.id });

    // Restricted bot CAN load allowed-direct and allowed-via-pack (body + reference)
    const okDirect = await callMcpTool(info.baseUrl, hub, restrictedSess.id, "nous_knowledge_load_skill", {
      name: "allowed-direct",
    });
    expect(okDirect.isError).toBe(false);
    expect((okDirect.data as { found: boolean; body: string }).body).toContain("Direct body.");

    const okPackRef = await callMcpTool(info.baseUrl, hub, restrictedSess.id, "nous_knowledge_load_skill", {
      name: "allowed-via-pack",
      reference: "references/guide.md",
    });
    expect(okPackRef.isError).toBe(false);
    expect((okPackRef.data as { found: boolean; content: string }).content).toContain("Pack ref.");

    // Restricted bot is REJECTED when attempting to load forbidden-skill (body OR reference)
    const deniedBody = await callMcpTool(info.baseUrl, hub, restrictedSess.id, "nous_knowledge_load_skill", {
      name: "forbidden-skill",
    });
    expect(deniedBody.isError).toBe(true);
    expect(deniedBody.text).toContain("FORBIDDEN_SKILL");

    const deniedRef = await callMcpTool(info.baseUrl, hub, restrictedSess.id, "nous_knowledge_load_skill", {
      name: "forbidden-skill",
      reference: "references/guide.md",
    });
    expect(deniedRef.isError).toBe(true);
    expect(deniedRef.text).toContain("FORBIDDEN_SKILL");

    // Wildcard (empty allowlist) and `"*"` bots CAN still load forbidden-skill
    for (const sid of [wildcardSess.id, starSess.id]) {
      const allowed = await callMcpTool(info.baseUrl, hub, sid, "nous_knowledge_load_skill", {
        name: "forbidden-skill",
      });
      expect(allowed.isError).toBe(false);
      expect((allowed.data as { found: boolean; body: string }).body).toContain("Secret skill body.");
    }
  });
});
