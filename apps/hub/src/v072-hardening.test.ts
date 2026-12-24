import { createServer } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import type { OutboundResponse } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HUB_VERSION, HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

interface UiFrame {
  scope: string;
  event: Record<string, unknown>;
}

describe("v0.7.2 HubServer hardening, Plan Bar, Workstream v2, Repo Files & Observatory filters", () => {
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

  async function connectUiSocket(
    baseUrl: string,
    apiToken: string,
  ): Promise<{ ws: WebSocket; frames: UiFrame[]; waitFor: (pred: (f: UiFrame) => boolean, timeoutMs?: number) => Promise<UiFrame> }> {
    const wsUrl = `${baseUrl.replace(/^http:/, "ws:")}/ws/ui?token=${encodeURIComponent(apiToken)}`;
    const frames: UiFrame[] = [];
    const waiters: Array<{ pred: (f: UiFrame) => boolean; resolve: (f: UiFrame) => void }> = [];

    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    // Attach message listener BEFORE awaiting open (prevent immediate-frame race)
    const helloPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("/ws/ui hello timeout")), 5000);
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf-8")) as UiFrame;
        frames.push(parsed);
        if (parsed.scope === "system" && parsed.event?.type === "hello") {
          clearTimeout(timer);
          resolve();
        }
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]!;
          if (w.pred(parsed)) {
            waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      });
      ws.on("error", reject);
    });
    await helloPromise;

    const waitFor = (pred: (f: UiFrame) => boolean, timeoutMs = 4000): Promise<UiFrame> => {
      const existing = frames.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise<UiFrame>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for UI frame")), timeoutMs);
        waiters.push({
          pred,
          resolve: (f) => {
            clearTimeout(timer);
            resolve(f);
          },
        });
      });
    };

    return { ws, frames, waitFor };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    agentVersion?: string;
    keyPair?: { publicKeyPem: string; privateKeyPem: string };
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }): Promise<{
    ws: WebSocket;
    keyPair: { publicKeyPem: string; privateKeyPem: string };
    calls: Array<{ method: string; params: Record<string, unknown> }>;
  }> {
    const keyPair = opts.keyPair ?? generateEd25519KeyPair();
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
                ...(opts.agentVersion ? { agentVersion: opts.agentVersion } : {}),
                capabilities: {
                  acpProviders: ["mock-acp"],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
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
        if (msg.method && msg.id) {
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
        }
      });
      ws.on("error", reject);
    });

    return { ws, keyPair, calls };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: unknown }> {
    const token = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    const text = body.result.content[0]?.text ?? "";
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    return { isError: body.result.isError, text, data };
  }

  it("[PR-A-P0-1/4/5/9 & P2] enforces live-diff 400 + mergeBaseOid, session delete UI broadcast, /turns 400 validation, structured approvals, 315s revival, and /updates/latest offline degradation", async () => {
    const dir = makeDir("nous-v072-pra");
    const allowedRoot = join(dir, "workspace");
    const repoDir = join(allowedRoot, "repo-a");
    mkdirSync(repoDir, { recursive: true });

    // Local mock updater server (healthy + broken endpoints)
    let updaterMode: "ok" | "error" = "ok";
    const mockUpdater = createServer((req, res) => {
      if (req.url === "/latest.json" && updaterMode === "ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            version: "0.7.9",
            notes: "Test mirror release",
            pub_date: "2026-12-24T00:00:00Z",
            releaseUrl: "https://example.invalid/releases/v0.7.9",
          }),
        );
        return;
      }
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("upstream unavailable");
    });
    await new Promise<void>((resolve) => mockUpdater.listen(0, "127.0.0.1", resolve));
    const updaterPort = (mockUpdater.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          mockUpdater.close(() => resolve());
        }),
    );

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
      updateManifestUrl: `http://127.0.0.1:${updaterPort}/broken.json`,
    });
    cleanups.push(() => hub.stop());

    // Register mock IM channel adapter to verify matchedRule/matchedSnippet in IM approval cards
    const channelDeliveries: OutboundResponse[] = [];
    const mockAdapter: ChannelAdapter = {
      id: "mock-im",
      capabilities: {
        streamingEdit: false,
        richCards: true,
        interactiveButtons: true,
        threads: true,
        attachments: false,
        recall: false,
        maxMessageBytes: 16_384,
      },
      start: async () => {},
      stop: async () => {},
      send: async (response) => {
        channelDeliveries.push(response);
        return { externalMessageId: `msg_${channelDeliveries.length}` };
      },
    };
    hub.registerChannel(mockAdapter);

    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };
    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    const missingPath = join(allowedRoot, "non-existent-wt");
    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-alpha",
      allowedRoots: [allowedRoot],
      agentVersion: "0.7.1",
      onRpc: (method, params) => {
        if (method === "worktree.live_diff") {
          if (params.worktreePath === missingPath) {
            throw new Error(`ENOENT: no such file or directory, stat '${missingPath}'`);
          }
          return {
            diff: "diff --git a/a.ts b/a.ts\n+const ok = 1;\n",
            mode: params.mode,
            baseRef: "main",
            mergeBaseOid: "deadbeef1234567",
            truncated: false,
          };
        }
        return { ok: true };
      },
    });

    // 1. Live diff: forwards mergeBaseOid, returns clean 400 on outside-allowed-roots / cross-OS / non-existent path
    const okDiffRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-alpha/worktrees/live-diff?worktreePath=${encodeURIComponent(repoDir)}&mode=vs_base&base=main`,
      { headers },
    );
    expect(okDiffRes.status).toBe(200);
    const okDiff = (await okDiffRes.json()) as { mergeBaseOid?: string; diff: string };
    expect(okDiff.mergeBaseOid).toBe("deadbeef1234567");

    const outsidePath = join(dir, "other-root", "repo");
    const outsideDiffRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-alpha/worktrees/live-diff?worktreePath=${encodeURIComponent(outsidePath)}`,
      { headers },
    );
    expect(outsideDiffRes.status).toBe(400);
    expect(((await outsideDiffRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const crossOsPath = HOST_PLATFORM === "win32" ? "/Users/dev/cross-node-repo" : "C:\\Users\\dev\\cross-node-repo";
    const crossOsRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-alpha/worktrees/live-diff?worktreePath=${encodeURIComponent(crossOsPath)}`,
      { headers },
    );
    expect(crossOsRes.status).toBe(400);
    expect(((await crossOsRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const missingDiffRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-alpha/worktrees/live-diff?worktreePath=${encodeURIComponent(missingPath)}`,
      { headers },
    );
    expect(missingDiffRes.status).toBe(400);
    expect(((await missingDiffRes.json()) as { error: string }).error).toBe("INVALID_WORKTREE_PATH");

    // 2. Strict Zod validation on POST /api/v1/sessions/:id/turns
    const bot = hub.orchestrator.createBot({
      name: "alpha-bot",
      defaultNodeId: "node-alpha",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: repoDir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    for (const badBody of [
      JSON.stringify({}),
      JSON.stringify({ userPrompt: "" }),
      JSON.stringify({ userPrompt: "   \n\t  " }),
      JSON.stringify({ userPrompt: 42 }),
      "{broken-json",
    ]) {
      const r = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
        method: "POST",
        headers,
        body: badBody,
      });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toBe("INVALID_REQUEST");
    }

    // 3. Structured L2 approval fields (matchedRule & matchedSnippet) via WS, /approvals, /inbox, /needs-you, and IM card
    hub.orchestrator.upsertChannelBinding("mock-im", "conv-42", sess.id, { conversationKey: "conv-42" });
    const approvalFramePromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "approval_req",
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "control",
        method: "policy.approval_request",
        params: {
          approvalId: "appr_v072_1",
          sessionId: sess.id,
          runId: "run_1",
          generation: sess.generation,
          source: "acp_permission_request",
          level: "L2",
          toolName: "bash",
          summary: "Destructive command detected",
          commandPreview: "echo hi\nrm -rf /var/data\necho done",
          matchedRule: "destructive_rm_rf",
          matchedSnippet: "rm -rf /var/data",
          createdAt: Date.now(),
        },
      }),
    );

    const approvalFrame = await approvalFramePromise;
    const approvalPayload = approvalFrame.event.payload as {
      matchedRule?: string;
      matchedSnippet?: string;
    };
    expect(approvalPayload.matchedRule).toBe("destructive_rm_rf");
    expect(approvalPayload.matchedSnippet).toBe("rm -rf /var/data");

    const approvalsRes = await fetch(`${info.baseUrl}/api/v1/approvals`, { headers });
    expect(approvalsRes.status).toBe(200);
    const approvalsJson = (await approvalsRes.json()) as {
      approvals: Array<{ approvalId: string; matchedRule?: string; matchedSnippet?: string }>;
    };
    expect(approvalsJson.approvals[0]?.approvalId).toBe("appr_v072_1");
    expect(approvalsJson.approvals[0]?.matchedRule).toBe("destructive_rm_rf");
    expect(approvalsJson.approvals[0]?.matchedSnippet).toBe("rm -rf /var/data");

    const inboxRes = await fetch(`${info.baseUrl}/api/v1/inbox`, { headers });
    expect(inboxRes.status).toBe(200);
    const inboxJson = (await inboxRes.json()) as {
      pendingApprovals: Array<{ matchedRule?: string; matchedSnippet?: string }>;
    };
    expect(inboxJson.pendingApprovals[0]?.matchedRule).toBe("destructive_rm_rf");
    expect(inboxJson.pendingApprovals[0]?.matchedSnippet).toBe("rm -rf /var/data");

    // Wait for outbox channel delivery and verify matchedRule + matchedSnippet in IM markdown
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const poll = () => {
        if (channelDeliveries.length > 0) return resolve();
        if (Date.now() > deadline) return reject(new Error("Timed out waiting for IM approval card"));
        setTimeout(poll, 25);
      };
      poll();
    });
    expect(channelDeliveries[0]?.markdown).toContain("destructive_rm_rf");
    expect(channelDeliveries[0]?.markdown).toContain("rm -rf /var/data");

    // 4. DELETE /api/v1/sessions/:id immediately broadcasts session_deleted + approvals_updated
    const delEvtPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "session_deleted",
    );
    const apprUpdPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "approvals_updated",
    );
    const delRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sess.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
    const delEvt = await delEvtPromise;
    expect((delEvt.event.payload as { sessionId: string; cancelledApprovals: string[] }).sessionId).toBe(
      sess.id,
    );
    expect(
      (delEvt.event.payload as { cancelledApprovals: string[] }).cancelledApprovals,
    ).toContain("appr_v072_1");
    const apprUpd = await apprUpdPromise;
    expect(
      (apprUpd.event.payload as { cancelledApprovals: string[] }).cancelledApprovals,
    ).toContain("appr_v072_1");

    // 5. Revival window 315s: dead control effect 305s old is revived upon node reconnect!
    const reviveSess = hub.orchestrator.createSession({ botId: bot.id });
    const deadTime = Date.now() - 305_000;
    hub.coreDb.db
      .prepare(
        `INSERT INTO outbox_effects (id, lane, effect_type, target, session_id, run_id, generation, payload_json, status, attempts, next_retry_at, last_error, created_at, updated_at)
         VALUES (?, 'control', 'policy.approval_resolve', ?, ?, NULL, 1, ?, 'dead', 5, 0, 'offline', ?, ?)`,
      )
      .run(
        "eff_revive_305s",
        "node-alpha",
        reviveSess.id,
        JSON.stringify({
          approvalId: "appr_revive",
          sessionId: reviveSess.id,
          generation: 1,
          decision: "allow_once",
          resolvedBy: "owner",
          resolvedAt: deadTime,
        }),
        deadTime,
        deadTime,
      );

    // Reconnect node-alpha with same keyPair -> triggers 315s revival!
    await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-alpha",
      allowedRoots: [allowedRoot],
      keyPair: node.keyPair,
    });
    const effRow = hub.coreDb.db
      .prepare("SELECT status FROM outbox_effects WHERE id = ?")
      .get("eff_revive_305s") as { status: string };
    expect(effRow.status).not.toBe("dead");

    // 6. GET /api/v1/updates/latest: graceful HTTP 200 offline degradation + safe ?endpoint mirror support
    const offlineUpdRes = await fetch(`${info.baseUrl}/api/v1/updates/latest?force=1`, { headers });
    expect(offlineUpdRes.status).toBe(200);
    const offlineUpd = (await offlineUpdRes.json()) as {
      available: boolean;
      checkFailed: boolean;
      reason: string;
      currentVersion: string;
      latestVersion: string | null;
    };
    expect(offlineUpd.available).toBe(false);
    expect(offlineUpd.checkFailed).toBe(true);
    expect(offlineUpd.reason).toBe("offline_or_unreachable");
    expect(offlineUpd.currentVersion).toBe(HUB_VERSION);
    expect(offlineUpd.latestVersion).toBeNull();

    const mirrorUrl = `http://127.0.0.1:${updaterPort}/latest.json`;
    const mirrorRes = await fetch(
      `${info.baseUrl}/api/v1/updates/latest?force=1&endpoint=${encodeURIComponent(mirrorUrl)}`,
      { headers },
    );
    expect(mirrorRes.status).toBe(200);
    const mirrorJson = (await mirrorRes.json()) as {
      available: boolean;
      checkFailed: boolean;
      version: string;
      latestVersion: string;
      currentVersion: string;
    };
    expect(mirrorJson.available).toBe(true);
    expect(mirrorJson.checkFailed).toBe(false);
    expect(mirrorJson.version).toBe("0.7.9");
    expect(mirrorJson.latestVersion).toBe("0.7.9");
    expect(mirrorJson.currentVersion).toBe(HUB_VERSION);

    const badEndpointRes = await fetch(
      `${info.baseUrl}/api/v1/updates/latest?endpoint=${encodeURIComponent("file:///etc/passwd")}`,
      { headers },
    );
    expect(badEndpointRes.status).toBe(400);
    expect(((await badEndpointRes.json()) as { error: string }).error).toBe(
      "INVALID_UPDATER_ENDPOINT",
    );
  });

  it("[PR-B-1/2 & PR-B-3 #7] forwards durable plan_update, exposes session v2 fields, runs workstream v2 MCP tools, multi-bot doc ownership, closure synthesis, and beforeSeq pagination", async () => {
    const dir = makeDir("nous-v072-prb");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);
    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-work",
      allowedRoots: [dir],
    });

    const coordBot = hub.orchestrator.createBot({
      name: "lead-bot",
      defaultNodeId: "node-work",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const workerABot = hub.orchestrator.createBot({
      name: "worker-a",
      defaultNodeId: "node-work",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const workerBBot = hub.orchestrator.createBot({
      name: "worker-b",
      defaultNodeId: "node-work",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const guestBot = hub.orchestrator.createBot({
      name: "guest-l0",
      defaultNodeId: "node-work",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L0",
    });

    const rootSess = hub.orchestrator.createSession({ botId: coordBot.id, title: "Lead session" });
    const childSess = hub.orchestrator.createSession({
      botId: workerABot.id,
      parentSessionId: rootSess.id,
      title: "Worker A child",
    });
    const unrelatedSess = hub.orchestrator.createSession({
      botId: workerBBot.id,
      title: "Unrelated worker B",
    });
    const guestSess = hub.orchestrator.createSession({ botId: guestBot.id });

    // 1. Durable plan_update forwarded over /ws/ui + exposed on GET /sessions & GET /sessions/:id
    const turnReceipt = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "plan-turn-1",
      sessionId: rootSess.id,
      cwd: dir,
      userPrompt: "Run plan steps",
    });
    const planFramePromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "plan_update" && f.event.sessionId === rootSess.id,
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.event",
        params: {
          sessionId: rootSess.id,
          runId: turnReceipt.runId,
          generation: turnReceipt.generation,
          seq: 1,
          event: {
            type: "plan_update",
            planId: "plan-1",
            source: "acp",
            entries: [
              { content: "Inspect schema", status: "completed", priority: "high" },
              { content: "Implement endpoint", status: "in_progress", priority: "high" },
              { content: "Run verification", status: "pending", priority: "medium" },
            ],
          },
        },
      }),
    );
    const planFrame = await planFramePromise;
    const planPayload = planFrame.event.payload as { snapshot?: { entries: unknown[] } };
    expect(planPayload.snapshot?.entries).toHaveLength(3);

    const getSessRes = await fetch(`${info.baseUrl}/api/v1/sessions/${rootSess.id}`, { headers });
    expect(getSessRes.status).toBe(200);
    const getSessJson = (await getSessRes.json()) as {
      session: {
        latestPlan?: { entries: unknown[] } | null;
        rolledOverTo?: string | null;
        lastTurnContextTokens?: number | null;
      };
    };
    expect(getSessJson.session.latestPlan?.entries).toHaveLength(3);
    expect("rolledOverTo" in getSessJson.session).toBe(true);
    expect("lastTurnContextTokens" in getSessJson.session).toBe(true);

    const listSessRes = await fetch(`${info.baseUrl}/api/v1/sessions`, { headers });
    const listSessJson = (await listSessRes.json()) as {
      sessions: Array<{ id: string; latestPlan?: { entries: unknown[] } | null }>;
    };
    expect(listSessJson.sessions.find((s) => s.id === rootSess.id)?.latestPlan?.entries).toHaveLength(3);

    // Finish rootSess turn cleanly so we can test archive behavior later
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: turnReceipt.runId,
      generation: turnReceipt.generation,
      event: {
        type: "done",
        finalText:
          "Final architecture shipped cleanly.\n\n## Friction\n- Symptom: SQLite lock contention on batch write\n- Root Cause: Concurrent unbatched inserts\n- Fix: Wrap multi-row writes in a single SQLite transaction",
      },
    });

    // 2. nous_workstream_create (L1): L0 blocked, secret blocked, valid call creates + binds subtree + broadcasts UI
    const l0Create = await callMcpTool(info.baseUrl, hub, guestSess.id, "nous_workstream_create", {
      title: "Blocked L0",
    });
    expect(l0Create.isError).toBe(true);
    expect(l0Create.text).toContain("FORBIDDEN_BY_L0_POLICY");

    const secretCreate = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_create", {
      title: "Safe Title",
      briefMd: "token: ghp_1234567890abcdefghij1234567890",
    });
    expect(secretCreate.isError).toBe(true);
    expect(secretCreate.text).toMatch(/secret/i);

    const wsCreatedUiPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "workstream_updated",
    );
    const createdMcp = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_create", {
      title: "Cross-Platform Taskbar Refactor",
      phase: "planning",
      briefMd: "# Goals\n- Unify plan bar\n- Harden multi-bot workstream docs",
      tags: ["v072", "ux"],
    });
    expect(createdMcp.isError).toBe(false);
    const createdData = createdMcp.data as {
      workstream: { id: string; coordinatorBotId: string; phase: string };
      boundSessionIds: string[];
    };
    expect(createdData.workstream.coordinatorBotId).toBe(coordBot.id);
    expect(createdData.workstream.phase).toBe("planning");
    expect(createdData.boundSessionIds).toContain(rootSess.id);
    expect(createdData.boundSessionIds).toContain(childSess.id);
    await wsCreatedUiPromise;

    const wsId = createdData.workstream.id;

    // 3. Multi-bot workstream_docs collaboration & DOC_OWNED_BY_ANOTHER_BOT ownership guard
    // Worker A (bound via subtree) CAN create its own doc
    const workerADoc = await callMcpTool(info.baseUrl, hub, childSess.id, "nous_workstream_write_doc", {
      slug: "api-plan",
      title: "API Plan",
      contentMd: "Detailed endpoint contract and pagination cursors.\n- 注意: always validate beforeSeq as integer.",
    });
    expect(workerADoc.isError).toBe(false);
    expect((workerADoc.data as { doc: { authorBotId: string } }).doc.authorBotId).toBe(workerABot.id);

    // Worker A CANNOT overwrite briefMd (single-writer)
    const workerABrief = await callMcpTool(info.baseUrl, hub, childSess.id, "nous_workstream_update_brief", {
      briefMd: "hijack",
    });
    expect(workerABrief.isError).toBe(true);
    expect(workerABrief.text).toContain("WORKSTREAM_SINGLE_WRITER_VIOLATION");

    // nous_workstream_bind_session rejects unrelated cross-bot session
    const badBind = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_bind_session", {
      workstreamId: wsId,
      sessionId: unrelatedSess.id,
    });
    expect(badBind.isError).toBe(true);
    expect(badBind.text).toContain("FORBIDDEN_SESSION_ACCESS");

    // Bind unrelatedSess via REST POST /api/v1/workstreams/:id/sessions/bind (owner action)
    const restBindRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${wsId}/sessions/bind`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: unrelatedSess.id, includeSubtree: true }),
    });
    expect(restBindRes.status).toBe(200);
    expect(((await restBindRes.json()) as { updatedSessionIds: string[] }).updatedSessionIds).toContain(
      unrelatedSess.id,
    );

    // Worker B (now bound) CANNOT overwrite Worker A's doc -> DOC_OWNED_BY_ANOTHER_BOT
    const workerBClobber = await callMcpTool(info.baseUrl, hub, unrelatedSess.id, "nous_workstream_write_doc", {
      slug: "api-plan",
      title: "Overwritten by B",
      contentMd: "clobbered",
    });
    expect(workerBClobber.isError).toBe(true);
    expect(workerBClobber.text).toContain("DOC_OWNED_BY_ANOTHER_BOT");

    // Worker B CAN create its own distinct doc
    const workerBOwnDoc = await callMcpTool(info.baseUrl, hub, unrelatedSess.id, "nous_workstream_write_doc", {
      slug: "qa-checklist",
      title: "QA Checklist",
      contentMd: "Verify responsive layout across desktop and mobile viewports.",
    });
    expect(workerBOwnDoc.isError).toBe(false);

    // Coordinator CAN still update Worker A's doc
    const coordManageDoc = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_write_doc", {
      slug: "api-plan",
      title: "API Plan (Final)",
      contentMd: "Finalized endpoint contract and pagination cursors.\n- 注意: always validate beforeSeq as integer.",
    });
    expect(coordManageDoc.isError).toBe(false);

    // 4. REST PATCH /api/v1/workstreams/:id phase update & POST /generate-closure-summary
    const patchPhaseRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${wsId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ phase: "ready_to_archive" }),
    });
    expect(patchPhaseRes.status).toBe(200);
    expect(((await patchPhaseRes.json()) as { workstream: { phase: string } }).workstream.phase).toBe(
      "ready_to_archive",
    );

    const genClosureRes = await fetch(
      `${info.baseUrl}/api/v1/workstreams/${wsId}/generate-closure-summary`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "deterministic" }),
      },
    );
    expect(genClosureRes.status).toBe(200);
    const closureJson = (await genClosureRes.json()) as {
      closureSummary: string;
      suggestedDrafts: Array<{ title: string; summary: string; contentMd: string; targetScope: string }>;
    };
    expect(closureJson.closureSummary).toContain("## 最终方案");
    expect(closureJson.closureSummary).toContain("## 关键拍板");
    expect(closureJson.closureSummary).toContain("## 踩坑与可复用结论");
    expect(closureJson.suggestedDrafts.length).toBeGreaterThan(0);

    // 5. nous_workstream_archive: rejects when another session is running unless forceRunning=true
    hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "child-running-1",
      sessionId: childSess.id,
      cwd: dir,
      userPrompt: "Long running child work",
    });

    const nonCoordArchive = await callMcpTool(info.baseUrl, hub, unrelatedSess.id, "nous_workstream_archive", {
      workstreamId: wsId,
    });
    expect(nonCoordArchive.isError).toBe(true);
    expect(nonCoordArchive.text).toContain("WORKSTREAM_COORDINATOR_REQUIRED");

    const blockedArchive = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_archive", {
      workstreamId: wsId,
      closureSummary: closureJson.closureSummary,
    });
    expect(blockedArchive.isError).toBe(true);
    expect(blockedArchive.text).toContain("WORKSTREAM_HAS_RUNNING_SESSIONS");

    const secretArchive = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_archive", {
      workstreamId: wsId,
      closureSummary: "apiKey: sk-1234567890abcdef1234567890abcdef",
      forceRunning: true,
    });
    expect(secretArchive.isError).toBe(true);
    expect(secretArchive.text).toMatch(/secret/i);

    const forcedArchive = await callMcpTool(info.baseUrl, hub, rootSess.id, "nous_workstream_archive", {
      workstreamId: wsId,
      closureSummary: closureJson.closureSummary,
      forceRunning: true,
    });
    expect(forcedArchive.isError).toBe(false);
    expect((forcedArchive.data as { workstream: { status: string } }).workstream.status).toBe("archived");

    // 6. GET /api/v1/sessions/:id/events?beforeSeq=...&limit=... pagination
    const pageSess = hub.orchestrator.createSession({ botId: coordBot.id, title: "Long history" });
    for (let i = 1; i <= 7; i += 1) {
      const rec = hub.orchestrator.submitTurn({
        callerId: "test",
        requestId: `hist-${i}`,
        sessionId: pageSess.id,
        cwd: dir,
        userPrompt: `Turn prompt ${i}`,
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: pageSess.id,
        runId: rec.runId,
        generation: rec.generation,
        event: { type: "done", finalText: `Reply ${i}` },
      });
    }

    const tailRes = await fetch(`${info.baseUrl}/api/v1/sessions/${pageSess.id}/events?tail=5`, {
      headers,
    });
    expect(tailRes.status).toBe(200);
    const tailJson = (await tailRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(tailJson.events).toHaveLength(5);
    expect(tailJson.hasMore).toBe(true);

    const firstCursor = tailJson.events[0]!.seq;
    const prevRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${pageSess.id}/events?beforeSeq=${firstCursor}&limit=5`,
      { headers },
    );
    expect(prevRes.status).toBe(200);
    const prevJson = (await prevRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(prevJson.events).toHaveLength(5);
    expect(prevJson.events.every((e) => e.seq < firstCursor)).toBe(true);
    expect(prevJson.events[0]!.seq).toBeLessThan(prevJson.events[4]!.seq);

    const allOlderRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${pageSess.id}/events?beforeSeq=${prevJson.events[0]!.seq}&limit=100`,
      { headers },
    );
    const allOlderJson = (await allOlderRes.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(allOlderJson.hasMore).toBe(false);
  });

  it("[PR-C-4 & PR-C-6] proxies repo files tree/content, persists node telemetry & deleteNode 409/force, filters observatory, and dismisses failed jobs accurately", async () => {
    const dir = makeDir("nous-v072-prc");
    const allowedRoot = join(dir, "repos");
    const repoPath = join(allowedRoot, "demo-app");
    mkdirSync(repoPath, { recursive: true });

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      port: 0,
      outboxPollMs: 25,
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);

    const node = await connectMockNode({
      wsUrl: info.localWsNodeUrl,
      nodeId: "node-files",
      allowedRoots: [allowedRoot],
      agentVersion: "0.7.1",
      onRpc: (method, params) => {
        if (method === "repo.list_files") {
          return {
            relPath: String(params.relPath ?? ""),
            entries: [
              { name: "src", path: "src", kind: "dir" },
              { name: "README.md", path: "README.md", kind: "file", size: 42 },
            ],
            truncated: false,
          };
        }
        if (method === "repo.read_file") {
          if (String(params.relPath).includes("..")) {
            throw new Error("Path traversal blocked");
          }
          return {
            path: String(params.relPath),
            size: 12,
            binary: false,
            truncated: false,
            content: "hello world\n",
          };
        }
        return { ok: true };
      },
    });

    // 1. Repo file tree & content proxy + allowedRoots validation
    const treeRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/tree?cwd=${encodeURIComponent(repoPath)}&path=src`,
      { headers },
    );
    expect(treeRes.status).toBe(200);
    const treeJson = (await treeRes.json()) as { entries: Array<{ name: string }> };
    expect(treeJson.entries.map((e) => e.name)).toContain("README.md");

    const fileRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/content?cwd=${encodeURIComponent(repoPath)}&path=README.md`,
      { headers },
    );
    expect(fileRes.status).toBe(200);
    expect(((await fileRes.json()) as { content: string }).content).toBe("hello world\n");

    const outsideFilesRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/tree?cwd=${encodeURIComponent(join(dir, "forbidden"))}`,
      { headers },
    );
    expect(outsideFilesRes.status).toBe(400);
    expect(((await outsideFilesRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const traversalRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/content?cwd=${encodeURIComponent(repoPath)}&path=../secret.txt`,
      { headers },
    );
    expect(traversalRes.status).toBe(400);

    // 2. Heartbeat persists cpuLoadPct / memoryUsedMb / agentVersion & broadcasts node_status
    const hbEvtPromise = ui.waitFor(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "node_status" &&
        (f.event.payload as { cpuLoadPct?: number } | undefined)?.cpuLoadPct === 37.5,
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "node.heartbeat",
        params: {
          nodeId: "node-files",
          timestamp: Date.now(),
          cpuLoadPct: 37.5,
          memoryUsedMb: 4096,
          agentVersion: "0.7.1-rc",
          activeRuns: [],
        },
      }),
    );
    await hbEvtPromise;

    const nodesListRes = await fetch(`${info.baseUrl}/api/v1/nodes`, { headers });
    const nodesListJson = (await nodesListRes.json()) as {
      nodes: Array<{ id: string; cpuLoadPct?: number | null; memoryUsedMb?: number | null; agentVersion?: string | null }>;
    };
    const nRec = nodesListJson.nodes.find((n) => n.id === "node-files");
    expect(nRec?.cpuLoadPct).toBe(37.5);
    expect(nRec?.memoryUsedMb).toBe(4096);
    expect(nRec?.agentVersion).toBe("0.7.1-rc");

    // 3. Observatory filters (?range=24h|7d|30d & ?botId=...)
    const bot1 = hub.orchestrator.createBot({
      name: "obs-bot-1",
      defaultNodeId: "node-files",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
    });
    const bot2 = hub.orchestrator.createBot({
      name: "obs-bot-2",
      defaultNodeId: "node-files",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
    });
    const s1 = hub.orchestrator.createSession({ botId: bot1.id });
    const s2 = hub.orchestrator.createSession({ botId: bot2.id });
    const r1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "obs-1",
      sessionId: s1.id,
      cwd: dir,
      userPrompt: "Turn 1",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: s1.id,
      runId: r1.runId,
      generation: r1.generation,
      event: { type: "usage", inputTokens: 1000, cachedTokens: 200, outputTokens: 300 },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: s1.id,
      runId: r1.runId,
      generation: r1.generation,
      event: { type: "done", finalText: "Observatory turn 1 complete" },
    });

    const obsFilteredRes = await fetch(
      `${info.baseUrl}/api/v1/observatory?range=7d&botId=${encodeURIComponent(bot1.id)}`,
      { headers },
    );
    expect(obsFilteredRes.status).toBe(200);
    const obsFiltered = (await obsFilteredRes.json()) as {
      filters?: { rangeHours?: number; botId?: string };
      sessions: { total: number };
      tokens: { totalInput: number };
    };
    expect(obsFiltered.filters?.rangeHours).toBe(168);
    expect(obsFiltered.filters?.botId).toBe(bot1.id);
    expect(obsFiltered.sessions.total).toBe(1);
    expect(obsFiltered.tokens.totalInput).toBe(1000);

    const badObsRange = await fetch(`${info.baseUrl}/api/v1/observatory?range=99y`, { headers });
    expect(badObsRange.status).toBe(400);

    // 4. Failed jobs dismiss + /api/v1/inbox & /api/v1/needs-you accuracy (> 8 failed jobs, no silent truncation!)
    const failedJobIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const rec = hub.orchestrator.submitTurn({
        callerId: "test",
        requestId: `fail-job-${i}`,
        sessionId: s2.id,
        cwd: dir,
        userPrompt: `Failing run ${i}`,
      });
      hub.orchestrator.ingestTurnEvent({
        sessionId: s2.id,
        runId: rec.runId,
        generation: rec.generation,
        event: { type: "error", code: "MOCK_FAIL", message: `Boom ${i}`, retryable: false },
      });
      const row = hub.coreDb.db
        .prepare("SELECT id FROM jobs WHERE run_id = ?")
        .get(rec.runId) as { id: string };
      failedJobIds.push(row.id);
    }

    const needsYouBefore = (await (
      await fetch(`${info.baseUrl}/api/v1/needs-you`, { headers })
    ).json()) as { failedJobs: Array<{ jobId: string }>; totalCount: number };
    expect(needsYouBefore.failedJobs).toHaveLength(10);
    expect(needsYouBefore.totalCount).toBe(10);

    const dismissEvtPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "jobs_updated",
    );
    const dismissOneRes = await fetch(
      `${info.baseUrl}/api/v1/jobs/${encodeURIComponent(failedJobIds[0]!)}/dismiss`,
      { method: "POST", headers },
    );
    expect(dismissOneRes.status).toBe(200);
    await dismissEvtPromise;

    const inboxAfterOne = (await (
      await fetch(`${info.baseUrl}/api/v1/inbox`, { headers })
    ).json()) as { failedJobs: Array<{ jobId: string }>; totalCount: number };
    expect(inboxAfterOne.failedJobs).toHaveLength(9);
    expect(inboxAfterOne.totalCount).toBe(9);

    const dismissAllRes = await fetch(`${info.baseUrl}/api/v1/jobs/dismiss-failed`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(dismissAllRes.status).toBe(200);
    expect(((await dismissAllRes.json()) as { dismissedCount: number }).dismissedCount).toBe(9);

    const inboxAfterAll = (await (
      await fetch(`${info.baseUrl}/api/v1/inbox`, { headers })
    ).json()) as { failedJobs: Array<{ jobId: string }>; totalCount: number };
    expect(inboxAfterAll.failedJobs).toHaveLength(0);
    expect(inboxAfterAll.totalCount).toBe(0);

    // 5. DELETE /api/v1/nodes/:id (409 while online, 503 for offline files/tree, 409 NODE_IN_USE without force, 200 with force)
    const delOnlineRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-files`, {
      method: "DELETE",
      headers,
    });
    expect(delOnlineRes.status).toBe(409);
    expect(((await delOnlineRes.json()) as { error: string }).error).toBe("NODE_ONLINE");

    // Reassign bots to another node before deleting node-files so only project/session references remain
    hub.orchestrator.upsertNode({
      id: "node-other",
      name: "node-other",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk-other",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      status: "offline",
    });
    hub.orchestrator.updateBot(bot1.id, { defaultNodeId: "node-other" });
    hub.orchestrator.updateBot(bot2.id, { defaultNodeId: "node-other" });

    // Disconnect node-files -> offline status broadcast
    const offlineEvtPromise = ui.waitFor(
      (f) =>
        f.scope === "durable" &&
        f.event.kind === "node_status" &&
        (f.event.payload as { nodeId?: string; status?: string } | undefined)?.nodeId === "node-files" &&
        (f.event.payload as { status?: string } | undefined)?.status === "offline",
    );
    node.ws.close();
    await offlineEvtPromise;

    // Offline node files/tree returns 503
    const offlineFilesRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-files/files/tree?cwd=${encodeURIComponent(repoPath)}`,
      { headers },
    );
    expect(offlineFilesRes.status).toBe(503);

    // Deleting offline node with sessions without ?force=true -> 409 NODE_IN_USE
    const delInUseRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-files`, {
      method: "DELETE",
      headers,
    });
    expect(delInUseRes.status).toBe(409);
    expect(((await delInUseRes.json()) as { error: string }).error).toBe("NODE_IN_USE");

    // Deleting offline node with ?force=true -> 200 + broadcasts node_deleted
    const nodeDeletedEvtPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "node_deleted",
    );
    const delForceRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-files?force=true`, {
      method: "DELETE",
      headers,
    });
    expect(delForceRes.status).toBe(200);
    const delForceJson = (await delForceRes.json()) as {
      deleted: boolean;
      nodeId: string;
      deletedSessionIds: string[];
    };
    expect(delForceJson.deleted).toBe(true);
    expect(delForceJson.deletedSessionIds.length).toBeGreaterThanOrEqual(2);
    await nodeDeletedEvtPromise;
  });

  it("v0.7.2 [Wave 2a]: streams ephemeral step_usage, tags delegation events, runs async Fast-Tier continuity brief on HTTP & IM rollover, broadcasts enriched session_rolled_over, and serves /traces, /workstreams/:id/trace, /rollover-chain & extended /observatory", async () => {
    const dir = makeDir("nous-hub-v072-wave2a");
    let briefCalls = 0;
    let shouldFailBrief = false;

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      port: 0,
      host: "127.0.0.1",
      outboxPollMs: 25,
      defaultCwd: dir,
      generateContinuityBrief: async (ctx) => {
        briefCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        if (shouldFailBrief) {
          throw new Error("Simulated Fast-Tier timeout");
        }
        return [
          "## Current Goal",
          `Continue ${ctx.title ?? ctx.sessionId} cleanly`,
          "## Completed Changes & Artifacts",
          `- Reason: ${ctx.rolloverReason ?? "hard_rollover"}`,
          "## Open Risks",
          "- None",
          "## Next Action",
          "- Proceed with remaining verification",
        ].join("\n");
      },
    });
    cleanups.push(() => hub.stop());
    const info = await hub.start();
    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const ui = await connectUiSocket(info.baseUrl, hub.apiToken);
    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-trace-a",
      allowedRoots: [dir],
      onRpc: (method) => {
        if (method === "session.run_turn") return { accepted: true };
        return { ok: true };
      },
    });

    const leadBot = hub.orchestrator.createBot({
      name: "lead-alpha",
      defaultNodeId: "node-trace-a",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });
    const workerBot = hub.orchestrator.createBot({
      name: "worker-beta",
      defaultNodeId: "node-trace-a",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-6",
      homeDir: dir,
      tokenBudgetPerRoot: 0,
    });

    const wsCreated = hub.orchestrator.createWorkstream({
      title: "Trace & Rollover Verification",
      coordinatorBotId: leadBot.id,
      briefMd: "# Brief\nVerify trace, rollover chain, and live step_usage.",
    });

    const rootSess = hub.orchestrator.createSession({
      botId: leadBot.id,
      title: "Root Coordinator Task",
      workstreamId: wsCreated.id,
    });

    // 1. Verify MCP nous_bot_delegate & nous_bot_delegate_batch include toolCategory, delegatedSessionId & batchId
    const mcpToken = hub.tools.signSessionToken(rootSess.id);
    const singleDelRes = await fetch(`${info.baseUrl}/mcp/v1/sessions/${rootSess.id}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "nous_bot_delegate",
          arguments: {
            targetBot: workerBot.id,
            prompt: "Inspect service logs",
            cwd: dir,
          },
        },
      }),
    });
    expect(singleDelRes.status).toBe(200);
    const singleDelJson = (await singleDelRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(singleDelJson.result.isError).toBe(false);
    const singleDelPayload = JSON.parse(singleDelJson.result.content[0]!.text) as {
      toolCategory: string;
      delegatedSessionId: string;
      childSessionId: string;
      runId: string;
    };
    expect(singleDelPayload.toolCategory).toBe("delegate");
    expect(singleDelPayload.delegatedSessionId).toBe(singleDelPayload.childSessionId);

    const childSessId = singleDelPayload.childSessionId;
    const childRunId = singleDelPayload.runId;

    const batchDelRes = await fetch(`${info.baseUrl}/mcp/v1/sessions/${rootSess.id}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "nous_bot_delegate_batch",
          arguments: {
            wakePolicy: "wait_all",
            tasks: [{ targetBot: workerBot.id, prompt: "Check build health", cwd: dir }],
          },
        },
      }),
    });
    expect(batchDelRes.status).toBe(200);
    const batchDelJson = (await batchDelRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    const batchPayload = JSON.parse(batchDelJson.result.content[0]!.text) as {
      toolCategory: string;
      batchId: string;
      delegatedSessionId: string;
      tasks: Array<{ toolCategory: string; delegatedSessionId: string; batchId: string }>;
    };
    expect(batchPayload.toolCategory).toBe("delegate");
    expect(batchPayload.batchId).toBeTruthy();
    expect(batchPayload.delegatedSessionId).toBeTruthy();
    expect(batchPayload.tasks[0]?.toolCategory).toBe("delegate");
    expect(batchPayload.tasks[0]?.batchId).toBe(batchPayload.batchId);

    // 2. Verify live step_usage from mock node -> /ws/ui ephemeral frame (with rootSessionId),
    //    live non-zero tokens in GET /sessions, GET /sessions/:id, GET /traces/:rootSessionId,
    //    and ZERO step_usage rows persisted to SQLite session_events!
    const stepUsageUiPromise = ui.waitFor(
      (f) =>
        f.scope === "ephemeral" &&
        f.event.sessionId === childSessId &&
        (f.event.delta as { type?: string } | undefined)?.type === "step_usage",
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "stream",
        method: "session.event",
        params: {
          sessionId: childSessId,
          runId: childRunId,
          generation: 1,
          seq: 1,
          event: {
            type: "step_usage",
            inputTokens: 45_000,
            cachedTokens: 35_000,
            uncachedInputTokens: 10_000,
            outputTokens: 800,
            currentContextTokens: 45_800,
            stepIndex: 1,
          },
        },
      }),
    );
    const stepUsageFrame = await stepUsageUiPromise;
    expect(stepUsageFrame.event.rootSessionId).toBe(rootSess.id);
    expect(stepUsageFrame.event.delta).toMatchObject({
      type: "step_usage",
      inputTokens: 45_000,
      cachedTokens: 35_000,
      uncachedInputTokens: 10_000,
      outputTokens: 800,
      currentContextTokens: 45_800,
      stepIndex: 1,
    });

    // Zero step_usage rows in SQLite session_events
    const stepUsageRows = hub.coreDb.db
      .prepare("SELECT COUNT(*) as cnt FROM session_events WHERE kind = 'step_usage'")
      .get() as { cnt: number };
    expect(stepUsageRows.cnt).toBe(0);

    // GET /api/v1/sessions/:id and GET /api/v1/sessions expose edgeKind, logicalLaneId, peakContextTokens & live tokens
    const childGetJson = (await (
      await fetch(`${info.baseUrl}/api/v1/sessions/${childSessId}`, { headers })
    ).json()) as {
      session: {
        id: string;
        edgeKind: string;
        logicalLaneId: string;
        totalInputTokens: number;
        peakContextTokens: number;
      };
    };
    expect(childGetJson.session.edgeKind).toBe("delegation");
    expect(childGetJson.session.logicalLaneId).toBe(childSessId);
    expect(childGetJson.session.totalInputTokens).toBe(45_000);
    expect(childGetJson.session.peakContextTokens).toBe(45_800);

    const listSessionsJson = (await (
      await fetch(`${info.baseUrl}/api/v1/sessions`, { headers })
    ).json()) as {
      sessions: Array<{ id: string; edgeKind: string; totalInputTokens: number; peakContextTokens: number }>;
    };
    const listedChild = listSessionsJson.sessions.find((s) => s.id === childSessId);
    expect(listedChild?.edgeKind).toBe("delegation");
    expect(listedChild?.totalInputTokens).toBe(45_000);
    expect(listedChild?.peakContextTokens).toBe(45_800);

    // GET /api/v1/traces/:rootSessionId shows live non-zero tokens while child is still running
    const liveTraceRes = await fetch(`${info.baseUrl}/api/v1/traces/${rootSess.id}`, { headers });
    expect(liveTraceRes.status).toBe(200);
    const liveTrace = (await liveTraceRes.json()) as {
      rootSessionId: string;
      summary: { botCount: number; tokens: { grossInput: number; uncachedInput: number; weightedCostUnits: number } };
      bots: Array<{ botId: string; sessions: Array<{ sessionId: string; hasLiveUsage?: boolean; tokens: { grossInput: number } }> }>;
      edges: Array<{ fromBotId: string; toBotId: string; kind: string; roundCount: number }>;
    };
    expect(liveTrace.rootSessionId).toBe(rootSess.id);
    expect(liveTrace.summary.botCount).toBe(2);
    expect(liveTrace.summary.tokens.grossInput).toBe(45_000);
    expect(liveTrace.summary.tokens.uncachedInput).toBe(10_000);
    expect(liveTrace.summary.tokens.weightedCostUnits).toBeGreaterThan(0);
    expect(liveTrace.edges).toHaveLength(1);
    expect(liveTrace.edges[0]).toMatchObject({
      fromBotId: leadBot.id,
      toBotId: workerBot.id,
      kind: "delegation",
    });

    // Send a delegation tool_start + tool_end over node WS and verify enrichment
    const rootTurn = hub.orchestrator.submitTurn({
      callerId: "test-root",
      requestId: "req-root-1",
      sessionId: rootSess.id,
      cwd: dir,
      userPrompt: "Coordinate worker task",
    });
    const toolEndUiPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "tool_result" && f.event.sessionId === rootSess.id,
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "stream",
        method: "session.event",
        params: {
          sessionId: rootSess.id,
          runId: rootTurn.runId,
          generation: rootTurn.generation,
          seq: 1,
          event: {
            type: "tool_start",
            callId: "call-del-1",
            name: "nous_bot_delegate",
            input: { targetBot: workerBot.id, prompt: "Inspect" },
          },
        },
      }),
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "stream",
        method: "session.event",
        params: {
          sessionId: rootSess.id,
          runId: rootTurn.runId,
          generation: rootTurn.generation,
          seq: 2,
          event: {
            type: "tool_end",
            callId: "call-del-1",
            output: JSON.stringify({ childSessionId: childSessId, batchId: batchPayload.batchId }),
            isError: false,
            durationMs: 42,
          },
        },
      }),
    );
    const toolEndFrame = await toolEndUiPromise;
    expect(toolEndFrame.event.payload).toMatchObject({
      callId: "call-del-1",
      toolCategory: "delegate",
      delegatedSessionId: childSessId,
      batchId: batchPayload.batchId,
    });

    // Complete root turn with high peak_context_tokens (>= 80% of gpt-5.4 272k window) to trigger rollover
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: rootTurn.runId,
      generation: rootTurn.generation,
      event: {
        type: "usage",
        inputTokens: 240_000,
        cachedTokens: 180_000,
        outputTokens: 4_000,
        peakContextTokens: 225_000,
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: rootSess.id,
      runId: rootTurn.runId,
      generation: rootTurn.generation,
      event: { type: "done", finalText: "Root turn 1 finished." },
    });

    // 3. Trigger HTTP rollover on POST /api/v1/sessions/:id/turns -> async Fast-Tier brief + enriched /ws/ui session_rolled_over!
    const rolloverUiPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "session_rolled_over" && f.event.sessionId === rootSess.id,
    );
    const rolloverTurnRes = await fetch(`${info.baseUrl}/api/v1/sessions/${rootSess.id}/turns`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "req-rollover-http-1" },
      body: JSON.stringify({ userPrompt: "Continue after rollover", cwd: dir }),
    });
    expect(rolloverTurnRes.status).toBe(202);
    const rolloverReceipt = (await rolloverTurnRes.json()) as {
      sessionId: string;
      runId: string;
      rolledOverFrom?: string;
      rolloverReason?: string;
      continuityBrief?: string;
    };
    expect(rolloverReceipt.rolledOverFrom).toBe(rootSess.id);
    expect(rolloverReceipt.sessionId).not.toBe(rootSess.id);
    expect(rolloverReceipt.rolloverReason).toBeTruthy();
    expect(rolloverReceipt.continuityBrief).toContain("## Current Goal");
    expect(briefCalls).toBe(1);

    const rolloverFrame = await rolloverUiPromise;
    expect(rolloverFrame.event.payload).toMatchObject({
      fromSessionId: rootSess.id,
      toSessionId: rolloverReceipt.sessionId,
      logicalLaneId: rootSess.id,
      generationIndex: 2,
      rolloverCount: 1,
      rootSessionId: rootSess.id,
      rolloverReason: rolloverReceipt.rolloverReason,
      continuityBrief: rolloverReceipt.continuityBrief,
    });

    // 4. Verify IM ChannelGateway rollover also uses submitTurnAsync with deterministic fallback on Fast-Tier error
    const gen2Id = rolloverReceipt.sessionId;
    hub.orchestrator.upsertChannelBinding("mock-im", "chat-rollover-1", gen2Id, {
      conversationKey: "chat-rollover-1",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: gen2Id,
      runId: rolloverReceipt.runId,
      generation: 1,
      event: { type: "usage", inputTokens: 235_000, cachedTokens: 175_000, outputTokens: 2_000, peakContextTokens: 228_000 },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: gen2Id,
      runId: rolloverReceipt.runId,
      generation: 1,
      event: { type: "done", finalText: "Gen 2 done." },
    });

    shouldFailBrief = true;
    const imRolloverPromise = ui.waitFor(
      (f) => f.scope === "durable" && f.event.kind === "session_rolled_over" && f.event.sessionId === gen2Id,
    );
    const mockIm: ChannelAdapter = {
      id: "mock-im",
      capabilities: {
        streamingEdit: false,
        richCards: true,
        interactiveButtons: true,
        threads: false,
        attachments: false,
        recall: false,
        maxMessageBytes: 16_384,
      },
      start: async () => undefined,
      stop: async () => undefined,
      send: async () => ({ externalMessageId: "m1" }),
    };
    hub.registerChannel(mockIm);
    await hub.channels.handleInbound({
      channelId: "mock-im",
      idempotencyKey: "im-msg-rollover-1",
      conversationKey: "chat-rollover-1",
      sender: { id: "owner-1", name: "Owner", isOwner: true },
      text: "Trigger IM rollover with deterministic fallback",
      attachments: [],
      timestamp: Date.now(),
    });
    const imRolloverFrame = await imRolloverPromise;
    expect(briefCalls).toBe(2);
    const imRolloverPayload = imRolloverFrame.event.payload as {
      fromSessionId: string;
      toSessionId: string;
      generationIndex: number;
      rolloverCount: number;
      continuityBrief: string;
    };
    expect(imRolloverPayload.fromSessionId).toBe(gen2Id);
    expect(imRolloverPayload.generationIndex).toBe(3);
    expect(imRolloverPayload.rolloverCount).toBe(2);
    expect(imRolloverPayload.continuityBrief.length).toBeGreaterThan(20);

    // Record L2 approval wait & complete childSess so Observatory toolLatencyByCategory includes approval_wait
    hub.orchestrator.recordApprovalRequest({
      approvalId: "appr_obs_1",
      sessionId: childSessId,
      runId: childRunId,
      generation: 1,
      source: "acp_permission_request",
      level: "L2",
      toolName: "bash",
      summary: "git push",
      createdAt: Date.now() - 120,
    });
    hub.orchestrator.resolveApproval({
      approvalId: "appr_obs_1",
      sessionId: childSessId,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: childSessId,
      runId: childRunId,
      generation: 1,
      event: { type: "usage", inputTokens: 45_000, cachedTokens: 35_000, outputTokens: 800, peakContextTokens: 45_800 },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: childSessId,
      runId: childRunId,
      generation: 1,
      event: { type: "done", finalText: "Child finished." },
    });

    // 5. Verify GET /api/v1/sessions/:id/rollover-chain, GET /api/v1/workstreams/:id/trace, and 404s
    const chainRes = await fetch(`${info.baseUrl}/api/v1/sessions/${imRolloverPayload.toSessionId}/rollover-chain`, {
      headers,
    });
    expect(chainRes.status).toBe(200);
    const chain = (await chainRes.json()) as {
      logicalLaneId: string;
      latestSessionId: string;
      rolloverCount: number;
      generations: Array<{ sessionId: string; generationIndex: number; rolloverReason: string | null; continuityBrief: string | null }>;
    };
    expect(chain.logicalLaneId).toBe(rootSess.id);
    expect(chain.latestSessionId).toBe(imRolloverPayload.toSessionId);
    expect(chain.rolloverCount).toBe(2);
    expect(chain.generations).toHaveLength(3);
    expect(chain.generations[0]?.continuityBrief).toContain("## Current Goal");
    expect(chain.generations[0]?.rolloverReason).toBeTruthy();

    const wsTraceRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${wsCreated.id}/trace`, { headers });
    expect(wsTraceRes.status).toBe(200);
    const wsTrace = (await wsTraceRes.json()) as {
      workstreamId: string;
      summary: { botCount: number; rolloverCount: number; sessionCount: number };
    };
    expect(wsTrace.workstreamId).toBe(wsCreated.id);
    expect(wsTrace.summary.botCount).toBe(2);
    expect(wsTrace.summary.rolloverCount).toBe(2);

    expect((await fetch(`${info.baseUrl}/api/v1/traces/sess_unknown_404`, { headers })).status).toBe(404);
    expect((await fetch(`${info.baseUrl}/api/v1/workstreams/ws_unknown_404/trace`, { headers })).status).toBe(404);
    expect((await fetch(`${info.baseUrl}/api/v1/sessions/sess_unknown_404/rollover-chain`, { headers })).status).toBe(404);

    // 6. Verify GET /api/v1/observatory?range=today|7d|30d|all returns extended fields
    for (const range of ["today", "7d", "30d", "all"] as const) {
      const obsRes = await fetch(`${info.baseUrl}/api/v1/observatory?range=${range}`, { headers });
      expect(obsRes.status).toBe(200);
      const obs = (await obsRes.json()) as {
        filters?: { range?: string };
        tokens: { uncachedInput?: number; weightedCostUnits?: number };
        dailyUsage: unknown[];
        byBot: Array<{ botId: string; uncachedInput: number }>;
        recentRuns: Array<{ rootSessionId: string; rolloverCount: number }>;
        toolLatencyByCategory: Array<{ category: string; calls: number; p50Ms: number; p95Ms: number; errorRate: number }>;
      };
      expect(obs.filters?.range).toBe(range);
      expect(typeof obs.tokens.uncachedInput).toBe("number");
      expect(typeof obs.tokens.weightedCostUnits).toBe("number");
      expect(obs.dailyUsage.length).toBeGreaterThanOrEqual(1);
      expect(obs.byBot.length).toBeGreaterThanOrEqual(2);
      expect(obs.recentRuns.some((r) => r.rootSessionId === rootSess.id && r.rolloverCount === 2)).toBe(true);
      expect(obs.toolLatencyByCategory.some((c) => c.category === "delegate")).toBe(true);
      expect(obs.toolLatencyByCategory.some((c) => c.category === "approval_wait")).toBe(true);
    }
  });
});
